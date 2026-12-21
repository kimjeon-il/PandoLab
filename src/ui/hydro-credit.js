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

export function presentReviewedHydroCredit(link, manifest, esaLink, esaLicenseLink, denmarkLink, denmarkLicenseLink, prutLink, prutPolicyLink, gepatschLink, gepatschLicenseLink) {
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
  const prut = manifest?.sources?.reviewedPrutReservoir;
  const eeaCatalogue = 'https://www.eea.europa.eu/en/datahub/datahubitem-view/73ab1aa2-2f69-4881-941d-4429875ca715';
  const eeaPolicy = 'https://sdi.eea.europa.eu/catalogue/api/records/708ff467-f737-4bc0-89bb-0ec8160e8727/attachments/WISE_WFD_ReferenceSpatialDataSets_2025-09%20v1.9.pdf';
  const eeaSource = 'https://water.discomap.eea.europa.eu/arcgis/rest/services/WISE_WFD/WFD2022_SurfaceWaterBody_WM/MapServer/17';
  const authorizedPrut = prut?.sourceId === 'ROLW13-1_B2' && prut.catalogue === eeaCatalogue
    && prut.policy === eeaPolicy && prut.url === eeaSource;
  presentCredit(prutLink, authorizedPrut ? eeaCatalogue : null,
    'Prut reservoir outline adapted from European Environment Agency (EEA), WISE WFD 2022 Reference Spatial Datasets v1.9; Romania reporting, ROLW13-1_B2.');
  presentCredit(prutPolicyLink, authorizedPrut ? eeaPolicy : null, 'EEA data use policy');
  const gepatsch = manifest?.sources?.reviewedGepatschReservoir;
  const ggnCatalogue = 'https://www.data.gv.at/datasets/ce50ffa6-5032-4771-90a2-1c48d6a0ac85?locale=de';
  const ggnSource = 'https://docs.umweltbundesamt.at/s/K5HSHMCrJTBwjLt/download';
  const authorizedGepatsch = gepatsch?.sourceId === '81' && gepatsch.catalogue === ggnCatalogue
    && gepatsch.license === ESA_LICENSE && gepatsch.url === ggnSource;
  presentCredit(gepatschLink, authorizedGepatsch ? ggnCatalogue : null,
    'Gepatsch reservoir outline adapted from BMLUK / Umweltbundesamt, Gesamtgewässernetz – Stehende Gewässer v19 (HYDROID 81).');
  presentCredit(gepatschLicenseLink, authorizedGepatsch ? ESA_LICENSE : null, 'CC BY 4.0');
}
