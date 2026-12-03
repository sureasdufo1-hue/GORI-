export function sessionEndpoint(id, action) {
  return '/api/sessions/' + encodeURIComponent(id) + (action ? '/' + action : '');
}

export function createApiClient(getToken, clearToken) {
  return async function api(url, body) {
    const options = {cache: 'no-store', credentials: 'same-origin'};
    if (body !== undefined) {
      options.method = 'POST';
      options.headers = {'Content-Type': 'application/json', 'x-hookai-token': getToken()};
      options.body = JSON.stringify(body);
    }
    const response = await fetch(url, options);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      if (body !== undefined && response.status === 403) clearToken();
      const message = data?.error || '서버 응답을 확인할 수 없습니다. (' + response.status + ')';
      throw Object.assign(new Error(message), {status: response.status, code: data?.code, details: data?.details});
    }
    return data;
  };
}
