// Social-link extraction regression — hostname-boundary matching.
// A URL like https://notinstagram.com/alice must never read as an Instagram
// account: platform identity is the HOSTNAME, not a substring of the URL.

import { extractSocialLinks, authorSocialLinks } from '../packages/core/src/social.js';

let failed = 0;
function check(name, cond) {
    if (cond) console.log(`ok  ${name}`);
    else { failed += 1; console.error(`FAIL ${name}`); }
}

const real = extractSocialLinks({
    author: [{ '@id': 'https://instagram.com/alice' }],
});
check('real instagram URL extracts', real.instagram === 'https://instagram.com/alice');

const subdomain = extractSocialLinks({
    author: [{ '@id': 'https://www.instagram.com/alice' }],
});
check('allowed subdomain extracts', subdomain.instagram === 'https://www.instagram.com/alice');

const hostile = extractSocialLinks({
    author: [{ '@id': 'https://notinstagram.com/alice' }],
});
check('notinstagram.com does not extract as instagram', !('instagram' in hostile));

const hostileX = extractSocialLinks({
    author: [{ '@id': 'https://notx.com/alice' }],
});
check('notx.com does not extract as twitter', !('twitter' in hostileX));

const hostileLinkedIn = extractSocialLinks({
    author: [{ '@id': 'https://notlinkedin.com/alice' }],
});
check('notlinkedin.com does not extract as linkedin', !('linkedin' in hostileLinkedIn));

const pathTrick = extractSocialLinks({
    author: [{ '@id': 'https://evil.example/instagram.com/alice' }],
});
check('platform domain in the path does not extract', !('instagram' in pathTrick));

const userinfoTrick = extractSocialLinks({
    author: [{ '@id': 'https://instagram.com@evil.example/alice' }],
});
check('platform domain in userinfo does not extract', !('instagram' in userinfoTrick));

// a later real URL must win when the first candidate was hostile — the
// false positive must never occupy the slot
const mixed = authorSocialLinks({
    sameAs: ['https://notinstagram.com/fake', 'https://instagram.com/real'],
});
check('real URL still extracts after a hostile candidate', mixed.instagram === 'https://instagram.com/real');

const xReal = authorSocialLinks({ sameAs: ['https://x.com/real'] });
check('x.com extracts as twitter', xReal.twitter === 'https://x.com/real');

const nonUrl = authorSocialLinks({ '@id': 'not a url at all' });
check('non-URL input degrades to nothing', Object.keys(nonUrl).length === 0);

if (failed) {
    console.error(`${failed} failed`);
    process.exit(1);
}
console.log('social regression passed');
