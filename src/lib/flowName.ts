/**
 * A short workflow name made from the user's request, so a new workflow needs no name typed in. The user can rename it
 * in the editor's title. Filler such as "Please show me" is dropped, the name is cut at a whole word, and a name that is
 * already taken gets a number.
 */
const MAX = 48;
const FILLER = /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:show\s+me|show|give\s+me|get\s+me|get|list|find|tell\s+me|i\s+need|i\s+want|we\s+need|make|create|build)?\s*(?:a\s+list\s+of\s+|a\s+list\s+|the\s+list\s+of\s+|all\s+(?:of\s+)?(?:the\s+)?|the\s+)?/i;
const LOOSE_END = /\s+(?:and|or|with|of|the|a|an|in|on|for|at|to|by|from|who|which|that|where|than|is|are|sorted|per)$/i;

export function nameFromRequest(request: string, taken: string[] = []): string {
  let text = request.replace(/\s+/g, ' ').trim().replace(/[.?!]+$/, '');
  const rest = text.replace(FILLER, '');
  if (rest.length >= 3) text = rest;
  if (text.length > MAX) {
    const cut = text.slice(0, MAX + 1);
    text = cut.slice(0, cut.lastIndexOf(' ') > 12 ? cut.lastIndexOf(' ') : MAX);
  }
  for (let i = 0; i < 3 && LOOSE_END.test(text); i++) text = text.replace(LOOSE_END, '');
  text = text.replace(/[,;:\s-]+$/, '');
  if (!text) return 'Untitled workflow';
  const base = text.charAt(0).toUpperCase() + text.slice(1);
  const used = new Set(taken.map(t => t.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!used.has(`${base} (${n})`.toLowerCase())) return `${base} (${n})`;
}
