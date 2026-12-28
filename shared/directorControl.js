export const DIRECTOR_INVITE_TTL = 15 * 60 * 1000;
export const DIRECTOR_LAYOUTS = ["single", "split", "pip", "nine"];
export const DIRECTOR_TRANSITIONS = ["CUT", "DISSOLVE", "FADE"];

export function directorSource(value) {
  return (Number.isInteger(value) && value >= 1 && value <= 9) ||
    value === "director" || value === "screen-share" ? value : null;
}

export function sanitizeDirectorCommand(payload = {}) {
  const { action, value } = payload;
  if (["preview", "secondary", "main"].includes(action) && directorSource(value)) return { action, value };
  if (action === "take") return { action };
  if (action === "standby" && typeof value === "boolean") return { action, value };
  if (action === "layout" && DIRECTOR_LAYOUTS.includes(value)) return { action, value };
  if (action === "transition" && DIRECTOR_TRANSITIONS.includes(value)) return { action, value };
  if (action === "duration" && Number.isInteger(value) && value >= 0 && value <= 5000) return { action, value };
  return null;
}

export function sanitizeDirectorState(payload = {}) {
  const composition = payload.programComposition || {};
  return {
    revision: Math.max(0, Number(payload.revision) || 0),
    preview: directorSource(payload.preview),
    secondaryPreview: directorSource(payload.secondaryPreview),
    mainCamera: directorSource(payload.mainCamera),
    compositionMode: DIRECTOR_LAYOUTS.includes(payload.compositionMode) ? payload.compositionMode : "single",
    programComposition: {
      mode: DIRECTOR_LAYOUTS.includes(composition.mode) ? composition.mode : "single",
      primary: directorSource(composition.primary),
      secondary: directorSource(composition.secondary)
    },
    transition: DIRECTOR_TRANSITIONS.includes(payload.transition) ? payload.transition : "CUT",
    duration: Math.max(0, Math.min(5000, Number(payload.duration) || 0)),
    standby: payload.standby === true,
    sources: (Array.isArray(payload.sources) ? payload.sources : []).slice(0, 11)
      .filter(source => directorSource(source?.id))
      .map(source => ({ id: source.id, name: String(source.name || "SOURCE").slice(0, 60) }))
  };
}
