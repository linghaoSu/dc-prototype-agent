/** Coordinates and typography use design pixels. The projection is read from the saved FIG. */
export interface FigAppearance {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  fill: string;
  text: string;
  fontSize: number;
  fontWeight: number;
  color: string;
}

export interface FigElement extends FigAppearance {
  id: string;
  kind: 'text' | 'button' | 'input' | 'select' | 'panel';
  name: string;
  options?: string[];
  action?: 'navigate' | 'submit' | 'filter';
  target?: string;
  component?: string;
  props?: Record<string, string | boolean | number>;
  variant?: string;
}

export interface FigScreen {
  id: string;
  name: string;
  width: number;
  height: number;
  elements: FigElement[];
}

export interface FigPrototype {
  revision: number;
  createdAt: number;
  source: 'feishu' | 'draft';
  sourceDigest: string;
  title: string;
  screens: FigScreen[];
  fileBase64: string;
  history: number[];
  conflicts: string[];
}

export interface FigChange {
  id: string;
  attributes: Partial<FigAppearance>;
  /** Optional project-local button component. */
  variant?: string;
}
export type FigMutation =
  | { action: 'generate'; expected: number; source: FigPrototype['source'] }
  | { action: 'edit'; expected: number; changes: FigChange[] }
  | { action: 'restore'; expected: number; revision: number };
export interface FigResponse {
  document: FigPrototype | null;
  linked: boolean;
}
