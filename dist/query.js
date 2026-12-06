import { usageError } from './errors.js';
export const MAILBOXES = ['inbox', 'sent', 'drafts', 'starred', 'important', 'snoozed', 'scheduled', 'spam', 'trash', 'anywhere'];
export const CATEGORIES = ['primary', 'social', 'promotions', 'updates', 'forums', 'reservations', 'purchases'];
const quote = (value) => (/[\s()"{}]/.test(value) ? `"${value.replace(/"/g, '')}"` : value);
/** A date (2026-12-01) becomes after:/before:; an age (3d, 2m, 1y) becomes newer_than:/older_than:. */
function when(flag, value) {
    const v = value.trim();
    const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v);
    if (date)
        return `${flag}:${date[1]}/${date[2].padStart(2, '0')}/${date[3].padStart(2, '0')}`;
    if (/^\d+[dmy]$/i.test(v))
        return `${flag === 'after' ? 'newer_than' : 'older_than'}:${v.toLowerCase()}`;
    throw usageError(`--${flag} takes a date like 2026-12-01 or an age like 3d, 2m or 1y (got "${value}").`);
}
export function buildQuery(filters) {
    const terms = [];
    if (filters.query?.trim())
        terms.push(filters.query.trim());
    const from = filters.from ?? [];
    if (from.length)
        terms.push(from.length === 1 ? `from:${quote(from[0])}` : `from:(${from.map(quote).join(' OR ')})`);
    const to = filters.to ?? [];
    if (to.length)
        terms.push(to.length === 1 ? `to:${quote(to[0])}` : `to:(${to.map(quote).join(' OR ')})`);
    if (filters.subject)
        terms.push(`subject:${quote(filters.subject)}`);
    if (filters.after)
        terms.push(when('after', filters.after));
    if (filters.before)
        terms.push(when('before', filters.before));
    for (const label of filters.label ?? [])
        terms.push(`label:${quote(label)}`);
    if (filters.category) {
        const c = filters.category.toLowerCase();
        if (!CATEGORIES.includes(c))
            throw usageError(`--category is one of ${CATEGORIES.join(', ')}.`);
        terms.push(`category:${c}`);
    }
    if (filters.unread)
        terms.push('is:unread');
    if (filters.starred)
        terms.push('is:starred');
    if (filters.attachment)
        terms.push('has:attachment');
    if (filters.larger) {
        if (!/^\d+[km]?$/i.test(filters.larger))
            throw usageError('--larger takes a size like 500k or 5M.');
        terms.push(`larger:${filters.larger.toUpperCase()}`);
    }
    let spamTrash = false;
    if (filters.in) {
        const box = filters.in.toLowerCase();
        if (!MAILBOXES.includes(box))
            throw usageError(`--in is one of ${MAILBOXES.join(', ')}.`);
        if (box === 'spam' || box === 'trash' || box === 'anywhere')
            spamTrash = true;
        terms.push(box === 'starred' || box === 'important' || box === 'snoozed' ? `is:${box}` : `in:${box}`);
    }
    // Nothing asked for: the inbox, like opening Gmail.
    if (!terms.length)
        terms.push('in:inbox');
    return { q: terms.join(' '), spamTrash };
}
