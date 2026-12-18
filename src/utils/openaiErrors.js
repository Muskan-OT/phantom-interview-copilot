// U2: an OpenAI failure in plain words, with what to do about it.
function describeOpenAIError({ status, code, message = '' } = {}) {
    const text = `${code || ''} ${message}`;
    if (status === 401 || /invalid_api_key|incorrect api key/i.test(text)) {
        return 'OpenAI rejected the API key. Check the OpenAI key on the start screen.';
    }
    if (/insufficient_quota|exceeded your current quota|no credits remaining/i.test(text)) {
        return 'Your OpenAI account is out of credit. Add credit at platform.openai.com, then try again.';
    }
    if (status === 429) return 'OpenAI rate limit reached. Wait a few seconds and try again.';
    if (status >= 500) return `OpenAI is having trouble (error ${status}). Try again shortly.`;
    if (!status && /fetch failed|net::ERR_|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT/i.test(text)) {
        return 'Could not reach OpenAI. Check your internet connection.';
    }
    return status ? `OpenAI error ${status}${message ? ': ' + message : ''}` : message;
}

async function openAIErrorFrom(response) {
    const body = await response.json().catch(() => ({}));
    return new Error(describeOpenAIError({ status: response.status, code: body.error?.code, message: body.error?.message }));
}

module.exports = { describeOpenAIError, openAIErrorFrom };
