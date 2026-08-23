// scrap-quilt — src/router.ts
// /ask model routing, ported from quilt-ai's router pattern:
//   question → router cell → cheap lane (deepseek-v4-flash) or strong lane
//   (glm-5.2 / qwen2.5-coder for code) → answer cell → spark.* / voice /
//   exhibit cells. Cheap carries casual chatter; strong carries code help.

export type Route = 'cheap' | 'strong';

export const MODELS: Record<Route, string> = {
  cheap: '@cf/deepseek-ai/deepseek-v4-flash-0731',   // proven fast lane
  strong: '@cf/zai-org/glm-5.2',                     // flagship lane (code help)
};

const CODE_HINTS = [
  'code', 'tile', 'program', 'loop', 'script', 'function', 'bug', 'error',
  'debug', 'compile', 'flash', 'hex', 'firmware', ' pwm', 'pid', 'kinematic',
  'formula', 'cell', 'api', 'endpoint', 'json', 'circuit', 'wiring', 'pin',
];
const WHY_HINTS = ['why', 'how does', 'explain how', 'what happens if', 'calculate', 'math'];
const STRONG_LEN = 160; // long, structured questions earn the strong lane

/** Router cell — pure, no model call. Decides the lane for /ask and /chat. */
export function routeQuestion(question: string): { route: Route; model: string; because: string[] } {
  const q = question.toLowerCase();
  const because: string[] = [];
  let strong = false;

  const codeHit = CODE_HINTS.filter(h => q.includes(h));
  if (codeHit.length) { strong = true; because.push(`code signal: ${codeHit.slice(0, 3).join(', ')}`); }
  if (question.length > STRONG_LEN) { strong = true; because.push(`long question (${question.length} ch)`); }
  const whyHit = WHY_HINTS.filter(h => q.includes(h));
  if (whyHit.length >= 2) { strong = true; because.push(`reasoning signal: ${whyHit.slice(0, 2).join(', ')}`); }
  if (/```|\bblockly\b|drive\s*\(|turn\s*\(/.test(q)) { strong = true; because.push('code-shaped input'); }

  if (!strong) because.push('casual lane — no strong signals');
  const route: Route = strong ? 'strong' : 'cheap';
  return { route, model: MODELS[route], because };
}
