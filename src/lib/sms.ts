interface SmsResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export function formatPhoneNumber(phone: string): string {
  // Remove all non-numeric characters
  let cleaned = phone.replace(/\D/g, '');

  // If it starts with '0' and is 10 digits long, change '0' to '254'
  if (cleaned.startsWith('0') && cleaned.length === 10) {
    cleaned = '254' + cleaned.substring(1);
  }

  // If it starts with '7' or '1' and is 9 digits long (local format without leading 0)
  if ((cleaned.startsWith('7') || cleaned.startsWith('1')) && cleaned.length === 9) {
    cleaned = '254' + cleaned;
  }

  return cleaned;
}

async function sendSingleSms(phone: string, message: string, retries = 2): Promise<SmsResult> {
  let apiUrl = process.env.BONGATECH_API_URL || 'https://bulk.bongatech.co.ke/api/v1/send-sms';
  if (apiUrl.includes('api.bongatech.co.ke/sms/v1/send') || apiUrl.includes('api.bongatech.co.ke')) {
    apiUrl = 'https://bulk.bongatech.co.ke/api/v1/send-sms';
  }
  const apiKey = process.env.BONGATECH_API_KEY || process.env.BONGATECH_API_TOKEN || process.env.BONGATECH_TOKEN || process.env.VERCEL_BONGATECH_API_KEY || process.env.VERCEL_BONGATECH_TOKEN;
  const senderId = process.env.BONGATECH_SENDER_ID || process.env.BONGATECH_SENDERID || process.env.VERCEL_BONGATECH_SENDER_ID;

  if (!apiKey || !senderId) {
    const missingKeys = [];
    if (!apiKey) missingKeys.push('API key/token (e.g., BONGATECH_API_KEY / BONGATECH_TOKEN)');
    if (!senderId) missingKeys.push('Sender ID (e.g., BONGATECH_SENDER_ID)');
    return {
      success: false,
      error: `BongaTech not configured: Missing ${missingKeys.join(' and ')}. Please configure these environment variables in your Vercel project settings.`
    };
  }

  const formattedPhone = formatPhoneNumber(phone);
  if (!formattedPhone) {
    return { success: false, error: `Invalid phone number "${phone}": Number contains no digits.` };
  }

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        phone: formattedPhone,
        sender: senderId,
        message,
      }),
      signal: AbortSignal.timeout(8000),
    });

    if (response.status === 429 && retries > 0) {
      console.warn(`[BongaTech SMS Rate Limit] 429 Too Many Requests for ${formattedPhone}. Retrying...`);
      await new Promise((resolve) => setTimeout(resolve, 800));
      return sendSingleSms(phone, message, retries - 1);
    }

    const responseText = await response.text();
    let data: any = {};
    try {
      data = JSON.parse(responseText);
    } catch {
      console.error('[BongaTech SMS Error] API returned non-JSON response:', {
        status: response.status,
        responseText,
        phone: formattedPhone,
        sender: senderId
      });
      return {
        success: false,
        error: `API returned non-JSON response: "${responseText.substring(0, 150)}" (Status: ${response.status})`
      };
    }

    if (response.ok) {
      return { success: true, messageId: data.messageId || data.id || data.message };
    }

    let errorMsg = data.message || data.error || '';
    if (data.errors && typeof data.errors === 'object') {
      const detailedErrors = Object.entries(data.errors)
        .map(([field, msgs]) => `${field}: ${Array.isArray(msgs) ? msgs.join(', ') : String(msgs)}`)
        .join('; ');
      errorMsg = errorMsg ? `${errorMsg} (${detailedErrors})` : detailedErrors;
    }

    console.error('[BongaTech SMS Error] Failed API response:', {
      status: response.status,
      error: errorMsg,
      data,
      phone: formattedPhone,
      sender: senderId
    });

    return {
      success: false,
      error: errorMsg || `SMS failed (Status: ${response.status}). Response: ${responseText.substring(0, 150)}`
    };
  } catch (error) {
    console.error('[BongaTech SMS Error] Fetch or network exception:', error);
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error during SMS request' };
  }
}

export async function sendSms(phone: string, message: string): Promise<SmsResult> {
  const numbers = String(phone || '').split(/[\/\,\;]/).map(p => p.trim()).filter(Boolean);
  if (numbers.length === 0) {
    return { success: false, error: 'Phone number is empty.' };
  }

  if (numbers.length === 1) {
    return sendSingleSms(numbers[0], message);
  }

  const results = await Promise.all(numbers.map(n => sendSingleSms(n, message)));
  const failed = results.filter(r => !r.success);
  if (failed.length === 0) {
    return { success: true, messageId: results.map(r => r.messageId).join(', ') };
  }
  if (failed.length === numbers.length) {
    return { success: false, error: failed.map(r => r.error).join('; ') };
  }

  return {
    success: true,
    messageId: results.filter(r => r.success).map(r => r.messageId).join(', '),
    error: `Partial failure: ${failed.map(r => r.error).join('; ')}`
  };
}

export interface BatchSmsItem {
  correlator: string;
  phone: string;
  message: string;
}

export interface BatchSmsResult {
  correlator: string;
  phone: string;
  success: boolean;
  messageId?: string;
  error?: string;
}

async function fallbackIndividualSends(
  toSend: { item: BatchSmsItem; formattedPhones: string[] }[],
  existingResults: BatchSmsResult[]
): Promise<BatchSmsResult[]> {
  const settled = await Promise.allSettled(
    toSend.map(async ({ item }) => {
      const res = await sendSms(item.phone, item.message);
      return {
        correlator: item.correlator,
        phone: item.phone,
        success: res.success,
        messageId: res.messageId,
        error: res.error,
      };
    })
  );

  for (const s of settled) {
    if (s.status === 'fulfilled') {
      existingResults.push(s.value);
    } else {
      existingResults.push({
        correlator: 'unknown',
        phone: '',
        success: false,
        error: s.reason?.message || 'Send failed',
      });
    }
  }

  return existingResults;
}

export async function sendBatchSms(
  items: BatchSmsItem[],
  retries = 2
): Promise<BatchSmsResult[]> {
  if (!items || items.length === 0) return [];

  const results: BatchSmsResult[] = [];
  const toSend: { item: BatchSmsItem; formattedPhones: string[] }[] = [];

  for (const item of items) {
    const numbers = String(item.phone || '').split(/[\/\,\;]/).map((p) => p.trim()).filter(Boolean);
    if (numbers.length === 0) {
      results.push({
        correlator: item.correlator,
        phone: item.phone,
        success: false,
        error: 'Phone number is empty.',
      });
      continue;
    }

    const formatted = numbers.map(formatPhoneNumber).filter(Boolean);
    if (formatted.length === 0) {
      results.push({
        correlator: item.correlator,
        phone: item.phone,
        success: false,
        error: `Invalid phone number "${item.phone}": contains no digits.`,
      });
      continue;
    }

    toSend.push({ item, formattedPhones: formatted });
  }

  if (toSend.length === 0) {
    return results;
  }

  let apiUrl = process.env.BONGATECH_API_URL || 'https://bulk.bongatech.co.ke/api/v1/send-sms';
  if (apiUrl.includes('api.bongatech.co.ke/sms/v1/send') || apiUrl.includes('api.bongatech.co.ke')) {
    apiUrl = 'https://bulk.bongatech.co.ke/api/v1/send-sms';
  }
  const apiKey =
    process.env.BONGATECH_API_KEY ||
    process.env.BONGATECH_API_TOKEN ||
    process.env.BONGATECH_TOKEN ||
    process.env.VERCEL_BONGATECH_API_KEY ||
    process.env.VERCEL_BONGATECH_TOKEN;
  const senderId =
    process.env.BONGATECH_SENDER_ID ||
    process.env.BONGATECH_SENDERID ||
    process.env.VERCEL_BONGATECH_SENDER_ID;

  if (!apiKey || !senderId) {
    for (const { item } of toSend) {
      results.push({
        correlator: item.correlator,
        phone: item.phone,
        success: false,
        error: 'BongaTech credentials not configured in environment.',
      });
    }
    return results;
  }

  const batchPayload: any[] = [];
  for (const { item, formattedPhones } of toSend) {
    for (let i = 0; i < formattedPhones.length; i++) {
      batchPayload.push({
        sender: senderId,
        message: item.message,
        phone: formattedPhones[i],
        correlator: item.correlator,
      });
    }
  }

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(batchPayload),
      signal: AbortSignal.timeout(9000),
    });

    if (response.status === 429 && retries > 0) {
      console.warn(`[BongaTech Batch Rate Limit] 429 received. Backing off for 1200ms...`);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return sendBatchSms(items, retries - 1);
    }

    const responseText = await response.text();
    let data: any = {};
    try {
      data = JSON.parse(responseText);
    } catch {
      return fallbackIndividualSends(toSend, results);
    }

    if (
      response.ok &&
      (data.status === true ||
        String(data.message || '').toLowerCase().includes('queued') ||
        data.messageId ||
        data.id)
    ) {
      for (const { item } of toSend) {
        results.push({
          correlator: item.correlator,
          phone: item.phone,
          success: true,
          messageId: data.messageId || (typeof data.data === 'object' && data.data?.uniqueId) || 'batch_queued',
        });
      }
      return results;
    }

    return fallbackIndividualSends(toSend, results);
  } catch (err: any) {
    console.warn('[BongaTech Batch Request Exception] Falling back to individual sends:', err?.message);
    return fallbackIndividualSends(toSend, results);
  }
}

export function buildSmsTemplate(params: {
  customerName: string;
  totalAmount: number | string;
  houseNumber: string;
  monthOfReceipt: string;
  balance: number | string;
}): string {
  const formatSmsAmount = (value: number | string): string => {
    if (typeof value === 'number') return value.toLocaleString();

    const numericValue = Number(String(value).replace(/,/g, '').trim());
    return String(value).trim() !== '' && Number.isFinite(numericValue)
      ? numericValue.toLocaleString()
      : String(value);
  };

  const formattedAmount = formatSmsAmount(params.totalAmount);
  const formattedBalance = formatSmsAmount(params.balance);
  const formattedMonth = params.monthOfReceipt.trim().toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  return `${params.customerName}, KES ${formattedAmount} received for House #${params.houseNumber} – ${formattedMonth} rent (previous month). Outstanding balance: KES ${formattedBalance}. Thank you.`;
}

export function buildWaterBillSmsTemplate(params: {
  customerName: string;
  month: string;
  previousAmount: number | string;
  currentAmount: number | string;
  amountPerUnit: number | string;
  totalAmount: number | string;
}): string {
  const formattedPrev = typeof params.previousAmount === 'number' ? params.previousAmount.toLocaleString() : (params.previousAmount ?? 0);
  const formattedCurr = typeof params.currentAmount === 'number' ? params.currentAmount.toLocaleString() : (params.currentAmount ?? 0);

  let formattedPerUnit = String(params.amountPerUnit ?? 0);
  if (typeof params.amountPerUnit === 'number') {
    formattedPerUnit = `KES ${params.amountPerUnit.toLocaleString()}`;
  } else if (formattedPerUnit && !formattedPerUnit.toUpperCase().includes('KES') && !isNaN(Number(formattedPerUnit))) {
    formattedPerUnit = `KES ${Number(formattedPerUnit).toLocaleString()}`;
  }

  let formattedTotal = String(params.totalAmount ?? 0);
  if (typeof params.totalAmount === 'number') {
    formattedTotal = `KES ${params.totalAmount.toLocaleString()}`;
  } else if (formattedTotal && !formattedTotal.toUpperCase().includes('KES') && !isNaN(Number(formattedTotal))) {
    formattedTotal = `KES ${Number(formattedTotal).toLocaleString()}`;
  }

  return `Dear ${params.customerName}, your ${params.month} water bill: Previous ${formattedPrev}, current ${formattedCurr}, per unit ${formattedPerUnit}. Total ${formattedTotal}. Thank you.`;
}
