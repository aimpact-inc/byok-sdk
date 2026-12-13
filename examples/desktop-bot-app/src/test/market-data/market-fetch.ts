import recordings from './tencent-eastmoney-2026-12-11.json';

const searches = { AAPL: 'searchUs', '00700': 'searchHk', '000001': 'searchFund', '510300': 'searchEtf' } as const;
const quotes = { sh600519: 'quoteCn', r_hk00700: 'quoteHk', usAAPL: 'quoteUs', jj000001: 'quoteFund' } as const;

export const recordedDates = { from: '2025-10-09', to: '2025-10-13' };

export const marketFetch: typeof fetch = async input => {
  const url = new URL(input instanceof Request ? input.url : input);
  const query = url.searchParams.get('q') ?? '';
  let key: keyof typeof recordings | undefined;
  if (url.hostname === 'smartbox.gtimg.cn') key = searches[query as keyof typeof searches];
  if (url.hostname === 'qt.gtimg.cn') key = quotes[query as keyof typeof quotes];
  if (url.hostname === 'web.ifzq.gtimg.cn') {
    if (url.pathname === '/appstock/app/minute/query') key = 'intraday';
    if (url.pathname === '/appstock/app/fqkline/get') {
      const symbol = url.searchParams.get('param')?.split(',')[0];
      key = symbol === 'sh000300' ? 'benchmark' : symbol === 'sh600519' ? 'price' : undefined;
    }
  }
  if (url.hostname === 'fund.eastmoney.com' && url.pathname === '/pingzhongdata/000001.js') key = 'fundDetail';
  if (url.hostname.endsWith('.eastmoney.com') && url.pathname.startsWith('/api/qt/stock/')) {
    return new Response(null, { status: 514 });
  }
  if (!key) throw new Error(`Unrecorded stock-sdk request: ${url.hostname}${url.pathname}`);
  return new Response(Uint8Array.from(Buffer.from(recordings[key], 'base64')));
};
