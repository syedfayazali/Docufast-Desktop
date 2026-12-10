// PC Pro: which printer an order goes to. The server tags each order 'bw', 'color' or 'photo'
// (passport photo sheets and photo collages) and says whether the shop's plan allows several
// printers. A kind with no printer chosen falls back: photo -> colour printer -> main printer.
const KIND_LABEL = { bw: 'B&W', color: 'Colour', photo: 'Photo' };

function orderKind(job) {
  if (job && ['bw', 'color', 'photo'].includes(job.kind)) return job.kind;
  return job && job.colorMode === 'color' ? 'color' : 'bw';   // older server: no kind sent
}

/** cfg: { printerName, printerBw, printerColor, printerPhoto }. Returns '' for the Windows default printer. */
function printerFor(job, cfg, routing) {
  const main = cfg.printerName || '';
  if (!routing) return main;
  const k = orderKind(job);
  if (k === 'photo') return cfg.printerPhoto || cfg.printerColor || main;
  if (k === 'color') return cfg.printerColor || main;
  return cfg.printerBw || main;
}

module.exports = { orderKind, printerFor, KIND_LABEL };
