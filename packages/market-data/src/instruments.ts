import { normalizeSymbol, type SearchResult } from 'stock-sdk';

export type Market = 'CN' | 'HK' | 'US';
const EXCHANGES = { sh: 'SSE', sz: 'SZSE', bj: 'BSE' } as const;
const US_EXCHANGES = { '105': 'NASDAQ', '106': 'NYSE', '107': 'AMEX' } as const;
const US_SUFFIXES = { OQ: '105', N: '106', AM: '107' } as const;
const CN_PREFIXES: Partial<Record<string, keyof typeof EXCHANGES>> = { SSE: 'sh', SZSE: 'sz', BSE: 'bj' };
export const CURRENCIES = { CN: 'CNY', HK: 'HKD', US: 'USD' } as const;

export interface Instrument {
  instrumentId: string;
  code: string;
  market: Market;
  exchange: string;
  providerSymbol: string;
  symbol: string;
  assetType: 'stock' | 'fund' | 'index';
}

function cnInstrument(exchange: keyof typeof EXCHANGES, code: string, index = false): Instrument {
  return {
    instrumentId: `${index ? 'idx' : 'eq'}_cn_${exchange}_${code}`, market: 'CN', exchange: EXCHANGES[exchange],
    code, symbol: `${code}.${exchange.toUpperCase()}`, providerSymbol: exchange + code, assetType: index ? 'index' : 'stock',
  };
}

function hkInstrument(code: string, index = false): Instrument {
  return {
    instrumentId: `${index ? 'idx' : 'eq'}_hk_${code.toLowerCase()}`, market: 'HK', exchange: index ? 'HSI' : 'HKEX',
    code, symbol: `${code}.HK`, providerSymbol: code, assetType: index ? 'index' : 'stock',
  };
}

function usInstrument(exchange: keyof typeof US_EXCHANGES, code: string): Instrument {
  return {
    instrumentId: `eq_us_${exchange}_${code.toLowerCase()}`, code, market: 'US', exchange: US_EXCHANGES[exchange],
    providerSymbol: `${exchange}.${code}`, symbol: code, assetType: 'stock',
  };
}

export function fundInstrument(code: string, exchange?: 'sh' | 'sz'): Instrument {
  return {
    instrumentId: `fund_cn_${exchange === undefined ? '' : exchange + '_'}${code}`, code, market: 'CN',
    exchange: exchange === undefined ? 'CN_FUND' : EXCHANGES[exchange], providerSymbol: code,
    symbol: `${code}.${exchange?.toUpperCase() ?? 'OF'}`, assetType: 'fund',
  };
}

export function parseInstrument(id: string): Instrument | undefined {
  const cn = /^(eq|idx)_cn_(sh|sz|bj)_(\d{6})$/i.exec(id);
  if (cn) return cnInstrument(cn[2]!.toLowerCase() as keyof typeof EXCHANGES, cn[3]!, cn[1]!.toLowerCase() === 'idx');
  const hk = /^eq_hk_(\d{5})$/i.exec(id);
  if (hk) return hkInstrument(hk[1]!);
  const us = /^eq_us_(105|106|107)_([a-z][a-z0-9.-]*)$/i.exec(id);
  if (us) return usInstrument(us[1]! as keyof typeof US_EXCHANGES, us[2]!.toUpperCase());
  const fund = /^fund_cn_(?:(sh|sz)_)?(\d{6})$/i.exec(id);
  if (fund) return fundInstrument(fund[2]!, fund[1]?.toLowerCase() as 'sh' | 'sz' | undefined);
  return BENCHMARKS.get(id.toLowerCase())?.instrument;
}

function benchmark(instrument: Instrument, name: string, ...aliases: string[]) {
  return { instrument, name, aliases };
}

const BENCHMARKS = new Map([
  benchmark(cnInstrument('sh', '000300', true), '沪深300', 'CSI300', 'HS300', '滬深300'),
  benchmark(cnInstrument('sh', '000905', true), '中证500', 'CSI500', '中證500'),
  benchmark(cnInstrument('sh', '000852', true), '中证1000', 'CSI1000', '中證1000'),
  benchmark(cnInstrument('sh', '000001', true), '上证指数', '上证综指', '上證指數', '上證綜指'),
  benchmark(cnInstrument('sz', '399001', true), '深证成指', '深證成指'),
  benchmark(cnInstrument('sz', '399006', true), '创业板指', '創業板指'),
  benchmark(cnInstrument('sh', '000688', true), '科创50', '科創50'),
  benchmark(hkInstrument('HSI', true), '恒生指数', '恒生指數', '恒指', 'hkHSI'),
  benchmark(hkInstrument('HSCEI', true), '恒生中国企业指数', '恒生中國企業指數', '恒生国企指数', '恒生國企指數', '国企指数', '國企指數', 'hkHSCEI'),
].map(entry => [entry.instrument.instrumentId, entry]));

export function benchmarkName(instrumentId: string): string | undefined {
  return BENCHMARKS.get(instrumentId)?.name;
}

export const lookupKey = (value: string) => value.replace(/\s+/gu, '').toUpperCase();
export function benchmarkCandidates(query: string) {
  return [...BENCHMARKS.values()]
    .filter(({ instrument, name, aliases }) =>
      [name, instrument.instrumentId, instrument.symbol, instrument.code, instrument.providerSymbol, ...aliases]
        .some(value => lookupKey(value) === query))
    .map(({ instrument, name }) => ({ ...instrument, name }));
}

export function searchInstrument(row: SearchResult): Instrument | undefined {
  const type = row.type.toUpperCase();
  const listedFund = /ETF|LOF/.test(type);
  if (row.category === 'fund' || listedFund) {
    const fund = /^(?:(sh|sz)|jj)?(\d{6})(?:\.(SH|SZ|OF))?$/i.exec(row.code);
    if (fund) {
      const exchange = (fund[1] ?? fund[3])?.toLowerCase();
      if (listedFund && (exchange === 'sh' || exchange === 'sz')) {
        return cnInstrument(exchange, fund[2]!);
      }
      return fundInstrument(fund[2]!);
    }
    // Foreign ETFs trade through the same quote and K-line routes as stocks.
    if (!listedFund || !/^(hk|us)$/i.test(row.market)) return undefined;
  } else if (row.category !== 'stock') {
    return undefined;
  }
  if (row.market.toLowerCase() === 'us') {
    // Tencent's search suffix carries the exchange needed by Eastmoney without a codes.us lookup.
    const us = /^us([a-z][a-z0-9.-]*)\.(OQ|N|AM)$/i.exec(row.code);
    return us ? usInstrument(US_SUFFIXES[us[2]!.toUpperCase() as keyof typeof US_SUFFIXES], us[1]!.toUpperCase()) : undefined;
  }
  try {
    const symbol = normalizeSymbol(row.code);
    if (symbol.market === 'HK') return hkInstrument(symbol.code);
    if (symbol.market === 'CN') {
      const exchange = CN_PREFIXES[symbol.exchange];
      if (exchange !== undefined) return cnInstrument(exchange, symbol.code);
    }
  } catch {
    // The search feed also includes instruments unsupported by these tools.
  }
  return undefined;
}
