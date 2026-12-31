/**
 * A time zone where it is about noon right now. The Done group counts from the viewer's midnight, so a fixture job
 * that ended 30 minutes ago falls into yesterday when the suite runs just after midnight. Pages that check "today"
 * open in this zone: the nearest midnight is then about 12 hours away either side.
 */
export const noonZone = (at = Date.now()): string => {
  const off = 12 - new Date(at).getUTCHours(); // -11..12
  return off === 0 ? 'Etc/GMT' : `Etc/GMT${off > 0 ? '-' : '+'}${Math.abs(off)}`; // Etc/GMT-N is UTC+N
};
