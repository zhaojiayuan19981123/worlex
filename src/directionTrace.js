export function resourceLabel(url, path = '') {
  try {
    const endpoint = new URL(url);
    if (!['http:', 'https:'].includes(endpoint.protocol)) return '';
    return `${endpoint.origin}${path}`;
  } catch { return ''; }
}

export function createTrace() {
  const events = [];
  const start = (tool, action, resource = '') => {
    const at = Date.now();
    const event = { tool, action, resource, at, status: 'running', elapsedMs: null, result: '' };
    events.push(event);
    return (status, result = '') => {
      if (event.status !== 'running') return;
      Object.assign(event, { status, result, elapsedMs: Date.now() - at });
    };
  };
  const closePending = (status, result) => {
    for (const event of events) {
      if (event.status === 'running') Object.assign(event, { status, result, elapsedMs: Date.now() - event.at });
    }
  };
  return { events, start, closePending };
}

export function describeLiterature(papers) {
  const byYear = new Map();
  let missingYear = 0;
  let withAbstract = 0;
  for (const paper of papers) {
    if (Number.isInteger(paper.year) && paper.year > 0) byYear.set(paper.year, (byYear.get(paper.year) || 0) + 1);
    else missingYear += 1;
    if (String(paper.abstract || '').trim()) withAbstract += 1;
  }
  return { byYear: [...byYear].sort(([a], [b]) => a - b), missingYear, withAbstract };
}
