const LICENSE = 'https://www.ign.es/resources/licencia/Condiciones_licenciaUso_IGN.pdf';
const SOURCE_ITEM = /^https:\/\/api-features\.idee\.es\/collections\/standingwater\/items\/[A-Z0-9]+\?f=json$/;

const ESA_DOI = 'https://doi.org/10.5281/zenodo.7254221';
const ESA_LICENSE = 'https://creativecommons.org/licenses/by/4.0/';
const ESA_TILE = /^https:\/\/esa-worldcover\.s3\.eu-central-1\.amazonaws\.com\/v200\/2021\/map\/ESA_WorldCover_10m_2021_v200_[NS][0-9]{2}[EW][0-9]{3}_Map\.tif$/;

function presentCredit(link, href, text) {
  if (!link) return;
  link.hidden = !href;
  link.textContent = href ? text : '';
  if (href) link.href = href;
  else link.removeAttribute('href');
}

export function presentReviewedHydroCredit(link, manifest, esaLink, esaLicenseLink, denmarkLink, denmarkLicenseLink) {
  const rows = manifest?.sources?.reviewedIgnStandingWater?.lakes;
  const source = Array.isArray(rows) && rows.find(row =>
    row?.source?.license === LICENSE && SOURCE_ITEM.test(row?.source?.url || ''))?.source;
  presentCredit(link, source ? LICENSE : null,
    'Obra derivada de IGR-HI v0 2019 CC-BY 4.0 Instituto Geográfico Nacional de España (ign.es)');
  const esa = manifest?.sources?.reviewedEsaWorldCoverLakeIslands;
  const authorizedEsa = esa?.doi === ESA_DOI && esa.license === ESA_LICENSE && ESA_TILE.test(esa.tile || '')
    && Array.isArray(esa.cut?.islands) && esa.cut.islands.length > 0;
  presentCredit(esaLink, authorizedEsa ? ESA_DOI : null,
    'Prespa island outlines adapted from © ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium.');
  presentCredit(esaLicenseLink, authorizedEsa ? ESA_LICENSE : null, 'CC BY 4.0');
  const denmark = manifest?.sources?.reviewedDenmarkLakes;
  const denmarkPolicy = 'https://mst.dk/om-miljoestyrelsen/data-og-databaser/miljoegis-data-om-natur-og-miljoe-paa-webkort';
  const authorizedDenmark = denmark?.license === ESA_LICENSE && denmark.licensePolicy === denmarkPolicy
    && denmark.attribution === 'Miljøstyrelsen (Danish Environmental Protection Agency)'
    && Array.isArray(denmark.lakes) && denmark.lakes.some(row => /^DKLAKE\d+$/.test(row?.sourceId ?? ''));
  presentCredit(denmarkLink, authorizedDenmark ? denmarkPolicy : null,
    'Arresø and Tange Sø outlines adapted from Miljøstyrelsen (Danish Environmental Protection Agency).');
  presentCredit(denmarkLicenseLink, authorizedDenmark ? ESA_LICENSE : null, 'CC BY 4.0');
}
