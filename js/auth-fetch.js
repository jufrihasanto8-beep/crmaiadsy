/* ── AI CRM Adsy · token login (dimuat paling awal di setiap halaman) ── */
/* ── Token login otomatis ke semua panggilan /api/ ──
   Server mengecek header x-crm-token. Kalau server membalas sesi tidak valid
   (header x-crm-auth: invalid), user diarahkan ke halaman login. */
(function() {
  if (window.__crmFetchPatched) return;
  window.__crmFetchPatched = true;
  const _fetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    init = init || {};
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const isApi = url.startsWith('/api/') || url.startsWith(location.origin + '/api/');
    if (!isApi) return _fetch(input, init);
    let token = null;
    try { token = (JSON.parse(localStorage.getItem('crm_user')) || {}).token || null; } catch {}
    const headers = new Headers(init.headers || (typeof input !== 'string' && input.headers) || {});
    if (token && !headers.has('x-crm-token')) headers.set('x-crm-token', token);
    return _fetch(input, Object.assign({}, init, { headers })).then(res => {
      if (res.status === 401 && res.headers.get('x-crm-auth') === 'invalid') {
        localStorage.removeItem('crm_user');
        if (!/login\.html$/.test(location.pathname)) location.href = 'login.html';
      }
      return res;
    });
  };
})();
