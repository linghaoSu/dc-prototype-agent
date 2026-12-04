export { checkDesignConformance, prepareDesignConformanceSources, SPACING_MIN_PX, PILL_RADIUS_PX, type CheckDesignConformanceInput, type PreparedDesignConformanceSources } from './check.js';
export { buildTokenTable, type TokenTable, type DesignToken, type TokenCategory } from './tokens.js';
export { buildComponentCatalog, matchElement, type ComponentCatalog, type CatalogComponent } from './catalog.js';
export { parseColor, formatColor, colorDistance, parseLengthPx, extractVarReferences } from './css-values.js';
export {
  createDesignConformanceService,
  type DesignConformanceService,
  type DesignConformanceServiceDeps,
  type DesignConformanceDesignSystem,
  type DesignConformanceProject,
} from './service.js';
export { createDesignSystemConformanceLoader, type DesignSystemConformanceLoaderDeps, type DesignSystemCatalogPartition } from './loader.js';
