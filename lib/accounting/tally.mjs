// TallyPrime connector. Written against Tally's documented integration interface:
//   - HTTP/XML gateway: TallyPrime listens on port 9000 and answers POSTed XML envelopes.
//   - ODBC: TallyPrime exposes a 32-bit ODBC driver (TallyODBC) for SQL-style reads.
// Both are real interfaces; this module talks to the XML gateway and documents the ODBC path.
// Nothing here pretends a gateway exists: probe() reports what it actually found.

const HOST = process.env.TALLY_HOST || '127.0.0.1';
const PORT = Number(process.env.TALLY_PORT || 9000);
const TIMEOUT_MS = Number(process.env.TALLY_TIMEOUT_MS || 1500);

export const endpoint = `http://${HOST}:${PORT}`;

// The envelope TallyPrime expects. TDL collection requests are sent as one XML document.
export function envelope(reportName, { from = '20260401', to = '20270101', extra = '' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <EXPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>${reportName}</REPORTNAME>
        <STATICVARIABLES>
          <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
          <SVTODATE TYPE="Date">${to}</SVTODATE>
          <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
          ${extra}
        </STATICVARIABLES>
      </REQUESTDESC>
    </EXPORTDATA>
  </BODY>
</ENVELOPE>`;
}

export async function send(xml) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: xml,
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, text };
  } catch (e) {
    const cause = e.cause?.code || e.code;
    const why = e.name === 'AbortError'
      ? `no response within ${TIMEOUT_MS} ms`
      : cause === 'ECONNREFUSED' ? `connection refused at ${endpoint}`
      : e.message;
    return { ok: false, status: 0, ms: Date.now() - started, error: why };
  } finally {
    clearTimeout(timer);
  }
}

// What the UI shows on every screen. Cached briefly so a page load does not hammer the port.
let probeCache = { at: 0, value: null };
export async function probe({ force = false } = {}) {
  if (!force && probeCache.value && Date.now() - probeCache.at < 15000) return probeCache.value;
  const r = await send(envelope('List of Companies'));
  const connected = Boolean(r.ok && /<ENVELOPE|<COMPANY|<DATA/i.test(r.text || ''));
  const value = {
    platform: 'TallyPrime',
    interface: 'HTTP/XML gateway',
    endpoint,
    odbc: 'TallyODBC (32-bit) — documented alternative, see docs/TALLY.md',
    connected,
    state: connected ? 'connected' : 'not_connected',
    detail: connected
      ? `Gateway answered in ${r.ms} ms`
      : r.error || `No TallyPrime gateway answered at ${endpoint} (HTTP ${r.status || 'n/a'})`,
    checkedAt: new Date().toISOString(),
    latencyMs: r.ms,
  };
  probeCache = { at: Date.now(), value };
  return value;
}

// Minimal Tally XML reader: pull the tags we ask for out of the response.
export function pick(text, tag) {
  const out = [];
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let m;
  while ((m = re.exec(text || ''))) out.push(m[1].trim());
  return out;
}

export function attr(text, tag, name) {
  const re = new RegExp(`<${tag}[^>]*\\b${name}="([^"]*)"`, 'i');
  const m = re.exec(text || '');
  return m ? m[1] : null;
}

export const requests = {
  ledgers: (range) => envelope('List of Ledgers', range),
  vouchers: (range) => envelope('List of Vouchers', range),
  outstandingReceivables: (range) => envelope('Outstanding Receivables', range),
  outstandingPayables: (range) => envelope('Outstanding Payables', range),
  trialBalance: (range) => envelope('Trial Balance', range),
  profitAndLoss: (range) => envelope('Profit & Loss A/c', range),
  balanceSheet: (range) => envelope('Balance Sheet', range),
  gstSummary: (range) => envelope('GST Summary', range),
};
