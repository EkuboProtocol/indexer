// Used ONLY via `bun --preload parity-harness/fetchRedirectPreload.ts src/price-sync/index.ts`
// so hardcoded upstream URLs in unmodified TS fetchers route to the local replay server.
const coingeckoBase = process.env.PARITY_COINGECKO_BASE_URL;
const sushiswapBase = process.env.PARITY_SUSHISWAP_BASE_URL;

if (coingeckoBase || sushiswapBase) {
  const originalFetch = globalThis.fetch;
  const patchedFetch = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let rewritten = rawUrl;
    if (
      coingeckoBase &&
      rawUrl.startsWith("https://pro-api.coingecko.com/api/v3")
    ) {
      rewritten =
        coingeckoBase.replace(/\/+$/, "") +
        rawUrl.slice("https://pro-api.coingecko.com/api/v3".length);
    } else if (sushiswapBase && rawUrl.startsWith("https://api.sushi.com")) {
      rewritten =
        sushiswapBase.replace(/\/+$/, "") +
        rawUrl.slice("https://api.sushi.com".length);
    }

    if (rewritten !== rawUrl) {
      if (input instanceof Request) {
        return originalFetch(new Request(rewritten, input), init);
      }
      return originalFetch(rewritten, init);
    }
    return originalFetch(input, init);
  };
  globalThis.fetch = Object.assign(patchedFetch, {
    preconnect: originalFetch.preconnect.bind(originalFetch),
  });
}
