import { DESIGN_LOOM_PRODUCT } from '@open-design/release';

/**
 * OpenRouter's app-attribution headers, sent on every request this daemon makes
 * to openrouter.ai (connection test, BYOK chat proxy, media generation). They
 * name the fork — its product name and its own repository — never the upstream
 * OpenDesign site: attribution follows the identity in `DESIGN_LOOM_PRODUCT`.
 */
export function openRouterAttributionHeaders(): Record<'HTTP-Referer' | 'X-Title', string> {
  return {
    'HTTP-Referer': DESIGN_LOOM_PRODUCT.repositoryUrl,
    'X-Title': DESIGN_LOOM_PRODUCT.name,
  };
}
