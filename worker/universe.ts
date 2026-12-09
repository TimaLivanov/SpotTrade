/**
 * Which spot bases count as an independent coin a bot may trade.
 *
 * Excludes quote-pegged stables, liquid-staking / wrapped derivatives (they
 * just track the underlying), tokenized stocks and money-market funds. One
 * list for everything: the auto-selection pool, the coin picker, validation.
 */

// Quote-pegged assets that should never appear in a "coins to trade" list.
const STABLE_BASES = new Set([
  "USDT", "USDC", "DAI", "TUSD", "FDUSD", "USDE", "USDD", "PYUSD", "BUSD", "USDP", "GUSD",
  "FRAX", "LUSD", "SUSD", "EURC", "EURT", "EURS", "USTC", "USDS", "USD1", "RLUSD", "XAUT", "PAXG",
  "AEUR", "EURI", "USDY", "USDR", "CRVUSD", "GHO", "MIM", "ALUSD", "DOLA", "SUSDS", "SDAI",
  "STABLE", "USDL", "USDX", "EUR", "USD",
]);
// Liquid-staking / wrapped derivatives: they track the underlying coin and are
// useless as an independent trading pair for a spot bot.
const DERIVATIVE_MARKERS = [
  "STETH", "WSTETH", "WBETH", "CBETH", "RETH", "METH", "STMATIC", "STSOL", "JITOSOL", "MSOL",
  "BNSOL", "BBSOL", "JUPSOL", "LRT", "STBTC", "STAVAX", "SFRXETH", "SFRX", "SUSDE", "SUSDS",
  "SDAI", "WEETH", "EZETH", "RSETH", "PUFETH", "OSETH", "RETH", "SOLVBTC", "TBTC", "WBTC",
  "CBBTC", "LBTC", "UBTC", "BTCB", "WETH", "WBNB", "WMATIC", "WPOL", "WAVAX", "WFTM", "WSOL",
];
// Tokenized stocks / ETFs (Bybit "X…" series, xStocks "…X" series, money-market funds).
const TOKENIZED_MARKERS = [
  "TSLAX", "NVDAX", "AAPLX", "MSFTX", "AMZNX", "METAX", "GOOGLX", "COINX", "MSTRX", "SPYX",
  "QQQX", "HOODX", "NFLXX", "AMDX", "PLTRX", "CRCLX", "GLDX", "SLVX", "USOX", "TBILL", "BUIDL",
  "BENJI", "OUSG", "STBT", "IB01", "SCHO", "SIVR", "IAUM", "SGOV", "SHV", "BIL",
];
// Real coins that match Bybit's "X" + ticker pattern for tokenized stocks.
const KNOWN_X_COINS = new Set([
  "XRP", "XLM", "XMR", "XTZ", "XEC", "XDC", "XCH", "XEM", "XRD", "XNO", "XVG", "XVS", "XPR",
  "XYM", "XCN", "XAI", "XPLA", "XION", "XYO", "XDB", "XHV", "XFT", "XRT", "XFI", "XCV", "XEP",
  "XHT", "XNL", "XPRT", "XTM", "XTP", "XUC", "XBY", "XDN", "XFC", "XKI", "XRA", "XSC", "XTK",
  "XTAG", "XSP", "XSR", "XST", "XUI", "XWC", "XWG", "XWIN", "XWP", "XYZ", "XPL", "XAN", "XNY",
  "XTER", "XEM", "XEMPIRE", "XAVE", "XCAD", "XDEFI", "XFT", "XSGD", "XIDR", "XUSD", "XEUR",
]);

export function isTradableBase(base: string): boolean {
  const upper = base.toUpperCase();
  if (!upper || STABLE_BASES.has(upper)) return false;
  if (upper.startsWith("USD") || upper.startsWith("EUR") || upper.endsWith("USD") || upper.endsWith("EUR")) return false;
  if (upper.startsWith("ST") && upper.length > 4 && STABLE_BASES.has(upper.slice(2))) return false;
  if (upper.startsWith("W") && upper.length > 2 && DERIVATIVE_MARKERS.includes(upper.slice(1))) return false;
  if (TOKENIZED_MARKERS.includes(upper)) return false;
  if (/^X[A-Z]{2,5}$/.test(upper) && !KNOWN_X_COINS.has(upper)) return false;
  return !DERIVATIVE_MARKERS.some((marker) => upper === marker || upper.includes(marker));
}
