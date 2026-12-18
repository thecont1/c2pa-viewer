// Social-link extraction from CreativeWork assertions, ported verbatim.

function hostMatches(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
}

function socialPlatformForUrl(value) {
    if (typeof value !== 'string') return null;
    let host;
    try {
        host = new URL(value).hostname.toLowerCase();
    } catch {
        return null;
    }
    if (hostMatches(host, 'instagram.com')) return 'instagram';
    if (hostMatches(host, 'twitter.com') || hostMatches(host, 'x.com')) return 'twitter';
    if (hostMatches(host, 'linkedin.com')) return 'linkedin';
    return null;
}

function insertSocialLink(out, value) {
    const platform = socialPlatformForUrl(value);
    if (platform && !out[platform]) out[platform] = value;
}

export function extractSocialLinks(assertionData) {
    const socialLinks = {};
    if (!assertionData) return socialLinks;

    const authorArray = assertionData.author;
    if (Array.isArray(authorArray)) {
        for (const author of authorArray) {
            if (author && typeof author === 'object') {
                const authorId = author['@id'] || '';
                if (authorId && typeof authorId === 'string') {
                    insertSocialLink(socialLinks, authorId);
                }
            }
        }
    }

    const socialMappings = {
        instagram: ['instagram', 'instagram_url'],
        twitter: ['twitter', 'twitter_url', 'x_url'],
        linkedin: ['linkedin', 'linkedin_url'],
    };
    for (const [socialType, keys] of Object.entries(socialMappings)) {
        if (socialLinks[socialType]) continue;
        for (const key of keys) {
            let value = assertionData[key];
            if (value) {
                if (typeof value !== 'string') value = String(value);
                if (!value.startsWith('http://') && !value.startsWith('https://')) {
                    value = `https://${value}`;
                }
                socialLinks[socialType] = value;
                break;
            }
        }
    }

    const urlField = assertionData.url;
    if (typeof urlField === 'string') {
        insertSocialLink(socialLinks, urlField);
    }

    const urls = assertionData.url;
    if (Array.isArray(urls)) {
        for (const url of urls) {
            if (typeof url !== 'string') continue;
            insertSocialLink(socialLinks, url);
        }
    }

    return socialLinks;
}

// Links that belong to one author, derived from that author's own metadata
// only — @id, url and sameAs. Assertion-wide extraction must never leak one
// author's accounts onto another author's row.
export function authorSocialLinks(author) {
    const links = {};
    if (!author || typeof author !== 'object') return links;
    const candidates = [];
    if (typeof author['@id'] === 'string') candidates.push(author['@id']);
    if (typeof author.url === 'string') candidates.push(author.url);
    if (Array.isArray(author.sameAs)) {
        for (const u of author.sameAs) if (typeof u === 'string') candidates.push(u);
    }
    for (const value of candidates) {
        insertSocialLink(links, value);
    }
    return links;
}
