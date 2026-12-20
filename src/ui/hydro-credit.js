const LICENSE = 'https://www.ign.es/resources/licencia/Condiciones_licenciaUso_IGN.pdf';
const SOURCE_ITEM = /^https:\/\/api-features\.idee\.es\/collections\/standingwater\/items\/[A-Z0-9]+\?f=json$/;

export function presentReviewedHydroCredit(link, manifest) {
  if (!link) return;
  const rows = manifest?.sources?.reviewedIgnStandingWater?.lakes;
  const source = Array.isArray(rows) && rows.find(row =>
    row?.source?.license === LICENSE && SOURCE_ITEM.test(row?.source?.url || ''))?.source;
  link.hidden = !source;
  link.textContent = source
    ? 'Obra derivada de IGR-HI v0 2019 CC-BY 4.0 Instituto Geográfico Nacional de España (ign.es)'
    : '';
  if (source) link.href = LICENSE;
  else link.removeAttribute('href');
}
