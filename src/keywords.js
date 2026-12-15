// Parsing of issue references in pull request text.
//
// GitHub links a pull request to an issue when the description uses one of
// nine closing keywords in front of an issue reference:
// https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue
// A bare "#12" or "related to #12" is a mention and closes nothing.

const KEYWORDS = 'close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved';
const REPO = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+';

/** Remove text GitHub does not turn into references: code and HTML comments. */
export function stripNonProse(text) {
  return String(text ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * Issue numbers that `text` closes in `repo` ("owner/name").
 * @param {string} text
 * @param {string} repo
 * @returns {number[]} sorted, unique
 */
export function closingRefs(text, repo) {
  const prose = stripNonProse(text);
  const re = new RegExp(
    `(?<![A-Za-z0-9_-])(?:${KEYWORDS}):?[ \\t]+(?:(${REPO})?#(\\d+)|https://github\\.com/(${REPO})/issues/(\\d+))(?![A-Za-z0-9_])`,
    'gi',
  );
  const out = new Set();
  for (const m of prose.matchAll(re)) {
    const refRepo = m[1] ?? m[3];
    const number = Number(m[2] ?? m[4]);
    if (refRepo && refRepo.toLowerCase() !== repo.toLowerCase()) continue;
    if (number > 0) out.add(number);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Every issue or pull request number `text` mentions in `repo`, closing or not.
 * This is all the naive bot looks at.
 * @param {string} text
 * @param {string} repo
 * @returns {number[]} sorted, unique
 */
export function mentions(text, repo) {
  const prose = stripNonProse(text);
  const re = new RegExp(
    `(?:(?<![A-Za-z0-9_/.-])(${REPO})?#(\\d+)|https://github\\.com/(${REPO})/(?:issues|pull)/(\\d+))(?![A-Za-z0-9_])`,
    'g',
  );
  const out = new Set();
  for (const m of prose.matchAll(re)) {
    const refRepo = m[1] ?? m[3];
    const number = Number(m[2] ?? m[4]);
    if (refRepo && refRepo.toLowerCase() !== repo.toLowerCase()) continue;
    if (number > 0) out.add(number);
  }
  return [...out].sort((a, b) => a - b);
}
