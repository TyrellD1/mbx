/** Small helpers for the human output: dates, sizes, columns and a little color. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const two = (n) => String(n).padStart(2, '0');
/** "14:05" today, "Dec 5" this year, "2025-12-05" before that. */
export function shortDate(iso, now = new Date()) {
    if (!iso)
        return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime()))
        return iso;
    if (d.toDateString() === now.toDateString())
        return `${two(d.getHours())}:${two(d.getMinutes())}`;
    if (d.getFullYear() === now.getFullYear())
        return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
/** "Tue 25 Nov 2026, 08:15" in local time. */
export function longDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime()))
        return iso;
    return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}
export function size(bytes) {
    if (bytes < 1024)
        return `${bytes} B`;
    if (bytes < 1024 * 1024)
        return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
/** Cuts to `width` characters with an ellipsis, then pads. */
export function cell(text, width) {
    const chars = [...text.replace(/\s+/g, ' ')];
    const cut = chars.length > width ? `${chars.slice(0, width - 1).join('')}…` : chars.join('');
    return cut + ' '.repeat(Math.max(0, width - [...cut].length));
}
export function paint(enabled) {
    const wrap = (open, close) => (s) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s);
    return { bold: wrap(1, 22), dim: wrap(2, 22), green: wrap(32, 39), yellow: wrap(33, 39), red: wrap(31, 39) };
}
