// Draggable widths for the Explorer and agent panes. Only the two CSS custom properties are set here,
// so an untouched pane keeps its responsive default and the stacked layout ignores both.
export type Side = 'files' | 'agent';
export type PaneWidths = Partial<Record<Side, number>>;
export const PANE_LIMITS = { files: { min: 200, max: 480 }, agent: { min: 300, max: 800 } } as const;
export const PANE_STORAGE_KEY = 'studio-pane-widths';
const SIDES = ['files', 'agent'] as const;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/**
 * Widths to apply for the preferred ones. The preferences are never modified, so they return when space does.
 * `space` is what Explorer, the middle area and the agent pane share. The agent pane gives way first.
 * The middle keeps 360px. Split preview asks for 720px, but never more than the default pane widths leave.
 */
export function layoutPanes(space: number, split: boolean, preferred: PaneWidths, defaults: Record<Side, number>) {
  const floor = split ? clamp(space - defaults.files - defaults.agent, 360, 720) : 360;
  const { files, agent } = PANE_LIMITS;
  const reserved = preferred.agent === undefined ? defaults.agent : agent.min;
  const filesMax = clamp(Math.round(space - floor - reserved), files.min, files.max);
  const filesWidth = preferred.files === undefined ? defaults.files : clamp(preferred.files, files.min, filesMax);
  const agentMax = clamp(Math.round(space - floor - filesWidth), agent.min, agent.max);
  const agentWidth = preferred.agent === undefined ? defaults.agent : clamp(preferred.agent, agent.min, agentMax);
  return { files: { width: filesWidth, max: filesMax }, agent: { width: agentWidth, max: agentMax } };
}

export function readPaneWidths(): PaneWidths {
  const widths: PaneWidths = {};
  try {
    const stored = JSON.parse(localStorage.getItem(PANE_STORAGE_KEY) ?? 'null') as Record<string, unknown> | null;
    for (const side of SIDES) {
      const value = stored?.[side];
      if (typeof value === 'number' && value >= PANE_LIMITS[side].min && value <= PANE_LIMITS[side].max) widths[side] = value;
    }
  } catch { /* corrupt or blocked storage: use the defaults */ }
  return widths;
}

export function savePaneWidths(widths: PaneWidths): void {
  try { localStorage.setItem(PANE_STORAGE_KEY, JSON.stringify(widths)); } catch { /* full or blocked: not remembered */ }
}

export function initPaneResize(workbench: HTMLElement): void {
  const nav = workbench.querySelector<HTMLElement>('.panel-links')!;
  const handles = SIDES.map((side) => ({
    side,
    element: workbench.querySelector<HTMLElement>(`.pane-resizer[data-side="${side}"]`)!,
    pane: workbench.querySelector<HTMLElement>(`#${side}-pane`)!,
  }));
  const preferred = readPaneWidths();
  const defaults = { files: 0, agent: 0 };
  let current: ReturnType<typeof layoutPanes> | undefined;
  // Below the breakpoint and on touch the panes are stacked and the stylesheet hides the separators.
  const stacked = () => getComputedStyle(handles[0]!.element).display === 'none';

  const render = () => {
    const split = workbench.dataset.preview === 'split';
    const space = workbench.clientWidth - nav.offsetWidth - (split ? 4 : 3);
    current = layoutPanes(space, split, preferred, defaults);
    for (const { side, element } of handles) {
      const { width, max } = current[side];
      if (preferred[side] === undefined) workbench.style.removeProperty(`--${side}-width`);
      else workbench.style.setProperty(`--${side}-width`, `${width}px`);
      element.setAttribute('aria-valuemin', String(PANE_LIMITS[side].min));
      element.setAttribute('aria-valuemax', String(max));
      element.setAttribute('aria-valuenow', String(Math.round(width)));
    }
  };
  // The default widths depend on the viewport and live in the stylesheet, so measure them without overrides.
  const refresh = () => {
    if (stacked()) return;
    for (const { side, pane } of handles) {
      workbench.style.removeProperty(`--${side}-width`);
      defaults[side] = pane.getBoundingClientRect().width;
    }
    render();
  };
  const resize = (side: Side, width: number) => {
    const next = Math.round(clamp(width, PANE_LIMITS[side].min, current![side].max));
    // A gesture that cannot move the pane must not replace a wider stored preference or pin a default.
    if (next === Math.round(current![side].width)) return;
    preferred[side] = next;
    render();
  };
  const reset = (side: Side) => {
    delete preferred[side];
    savePaneWidths(preferred);
    refresh();
  };

  for (const { side, element } of handles) {
    // Moving a separator to the right widens Explorer and narrows the agent pane.
    const direction = side === 'files' ? 1 : -1;
    let drag: { x: number; width: number; moved: boolean } | undefined;
    element.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !current) return;
      drag = { x: event.clientX, width: current[side].width, moved: false };
      element.setPointerCapture(event.pointerId);
      workbench.dataset.resizing = side;
    });
    element.addEventListener('pointermove', (event) => {
      if (!drag || (!drag.moved && event.clientX === drag.x)) return;
      drag.moved = true;
      resize(side, drag.width + direction * (event.clientX - drag.x));
    });
    // Fires after both pointerup and pointercancel. A click without movement stores nothing.
    element.addEventListener('lostpointercapture', () => {
      if (drag?.moved) savePaneWidths(preferred);
      drag = undefined;
      delete workbench.dataset.resizing;
    });
    element.addEventListener('dblclick', () => reset(side));
    element.addEventListener('keydown', (event) => {
      if (!current || event.altKey || event.ctrlKey || event.metaKey) return;
      const step = event.shiftKey ? 64 : 16;
      const { width, max } = current[side];
      const target = event.key === 'ArrowLeft' ? width - direction * step
        : event.key === 'ArrowRight' ? width + direction * step
          : event.key === 'Home' ? PANE_LIMITS[side].min
            : event.key === 'End' ? max : undefined;
      if (event.key === 'Enter') reset(side);
      else if (target === undefined) return;
      else {
        resize(side, target);
        savePaneWidths(preferred);
      }
      event.preventDefault();
    });
  }

  new ResizeObserver(refresh).observe(workbench);
  new MutationObserver(refresh).observe(workbench, { attributes: true, attributeFilter: ['data-preview'] });
  refresh();
}
