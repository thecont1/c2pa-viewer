// Curated plain-language knowledge base for C2PA validation status codes.
//
// The upstream machine-readable definitions live in c2pa-rs's
// validation_results.rs and in the C2PA Technical Specification's validation
// chapter. This module deliberately explains operationally useful meaning —
// especially the difference between integrity failures (the bytes or manifest
// changed), credential/trust failures (the signer cannot be confirmed), and
// informational time-stamp findings.

const SPEC_VALIDATION = 'C2PA Technical Specification — Validation, existing-manifest status codes';
const CAWG_IDENTITY_SPEC = 'CAWG Identity Assertion specification — validation status codes';

function entry(title, severity, explanation, whatItMeans, commonCauses, specReference = SPEC_VALIDATION) {
    return { title, severity, explanation, what_it_means: whatItMeans, common_causes: commonCauses, spec_reference: specReference };
}

export const VALIDATION_CODES = {
    'claimSignature.validated': entry(
        'Claim signature validated',
        'info',
        'The cryptographic signature over the C2PA claim verified successfully.',
        'The claim has not been altered since it was signed. This is an integrity result, not by itself proof that the signer is trustworthy or that the depicted scene is real.',
        ['Normal result for a well-formed, intact signed manifest.']
    ),
    'claimSignature.mismatch': entry(
        'Claim signature does not match',
        'error',
        'The cryptographic signature over the C2PA claim failed validation.',
        'The claim or signature bytes changed after signing, or the signature was never correct. Treat the manifest as invalid.',
        [
            'Manifest or signature bytes were edited, corrupted, or re-serialized after signing.',
            'A transcoding or metadata-writing tool preserved part of the C2PA data but rewrote the wrong bytes.',
            'The asset is a tampered copy of a signed file.'
        ]
    ),
    'claimSignature.insideValidity': entry(
        'Signed inside credential validity',
        'info',
        'The signing certificate was within its validity period at the signing time.',
        'The signature was created while the signing credential was supposed to be valid.',
        ['Normal result for a correctly time-stamped or dated signature.']
    ),
    'claimSignature.outsideValidity': entry(
        'Signed outside credential validity',
        'error',
        'The claim signature was created outside the validity period of the signing credential.',
        'The signing-time evidence conflicts with the certificate validity window, so the signature cannot be relied on as a normal valid signature.',
        [
            'The certificate expired or was not yet valid at the claimed signing time.',
            'The signing time or time-stamp is incorrect or has been manipulated.',
            'The signer used a test or misconfigured certificate.'
        ]
    ),

    'signingCredential.trusted': entry(
        'Signing credential trusted',
        'info',
        'The signing credential chains to or is explicitly present in a trust list used by the validator.',
        'The signer is recognized by the selected trust configuration. This strengthens provenance attribution, but it still is not a statement that the image content is real.',
        ['The asset was signed by a product or organization on the C2PA trust list or interim trust list.']
    ),
    'signingCredential.untrusted': entry(
        'Signing credential not trusted',
        'warning',
        'The signing credential is not listed on the validator\'s trust list.',
        'The manifest can still be cryptographically valid, but the validator cannot confirm that the signer is a recognized trusted actor. This usually produces the valid_untrusted verdict rather than invalid.',
        [
            'The asset was signed with a self-signed, test, or development certificate.',
            'The signer is legitimate but has not been added to the selected trust list.',
            'The configured trust list is old or narrower than the signer ecosystem.'
        ]
    ),
    'signingCredential.expired': entry(
        'Signing credential expired',
        'error',
        'The signing credential has expired.',
        'The certificate can no longer provide normal present-day validity. A trusted time-stamp may still prove the signature was made while the certificate was valid; without one, the manifest cannot be relied on as valid.',
        [
            'The certificate lifetime ended after the asset was signed.',
            'The manifest lacks a trusted time-stamp establishing signing inside the validity window.',
            'The signing system continued using an expired certificate.'
        ]
    ),

    'timeStamp.validated': entry(
        'Time-stamp validated',
        'info',
        'The time-stamp credential is well-formed and its message imprint and validity are correct.',
        'The signed time evidence cryptographically matches the claim.',
        ['Normal result for a manifest carrying a valid RFC 3161-style time-stamp.']
    ),
    'timeStamp.trusted': entry(
        'Time-stamp trusted',
        'info',
        'The time-stamp credential is listed on the validator\'s time-stamp trust list.',
        'The validator recognizes the time-stamping authority, so the signing time can be trusted according to the selected trust configuration.',
        ['The signer used a time-stamping authority trusted by the validator.']
    ),
    'timeStamp.mismatch': entry(
        'Time-stamp does not match',
        'warning',
        'The time-stamp does not correspond to the contents of the claim.',
        'The time evidence is inconsistent with the claim. In c2pa-rs this is informational rather than automatically fatal: validation can continue as if no reliable time-stamp were present.',
        [
            'The claim was changed after the time-stamp token was created.',
            'The time-stamp token was copied from another manifest.',
            'The token is malformed or was embedded incorrectly.'
        ]
    ),

    'assertion.hashedURI.match': entry(
        'Assertion reference hash matches',
        'info',
        'The hash of a referenced assertion matches the hash declared by the claim.',
        'That assertion is intact and is the same data the signer referred to.',
        ['Normal result for an intact manifest.']
    ),
    'assertion.hashedURI.mismatch': entry(
        'Assertion reference hash mismatch',
        'error',
        'The hash of a referenced assertion does not match the hash declared by the claim.',
        'An assertion changed after signing, or the claim reference points at the wrong bytes. The manifest integrity is broken.',
        [
            'A metadata assertion was edited after signing.',
            'Manifest data was corrupted or selectively copied.',
            'A tool rewrote an assertion without resigning the claim.'
        ]
    ),
    'assertion.dataHash.match': entry(
        'Asset data hash matches',
        'info',
        'The hash of the covered asset byte range matches the data-hash assertion.',
        'The covered asset bytes are unchanged since signing.',
        ['Normal result for an intact asset.']
    ),
    'assertion.dataHash.mismatch': entry(
        'Asset data hash mismatch',
        'error',
        'The hash of the covered asset bytes does not match the data-hash assertion.',
        'The asset content changed after signing. This is the classic tampering signal: the provenance manifest no longer describes these exact bytes.',
        [
            'The image pixels or encoded image stream were modified after signing.',
            'The file was recompressed, transcoded, or rewritten without creating a new valid manifest.',
            'The manifest was copied onto a different asset.'
        ]
    ),
    'assertion.missing': entry(
        'Assertion missing',
        'error',
        'An assertion listed in the claim is missing from the manifest.',
        'The manifest is incomplete and cannot be validated as originally signed.',
        [
            'A metadata-editing tool removed a C2PA assertion.',
            'The manifest was truncated or corrupted.',
            'A redaction or migration process removed data without updating the claim correctly.'
        ]
    ),

    'ingredient.manifest.validated': entry(
        'Ingredient manifest validated',
        'info',
        'The hash of an ingredient\'s referenced C2PA manifest validated successfully.',
        'The referenced ingredient provenance is intact.',
        ['Normal result for a valid ingredient with embedded provenance.']
    ),
    'ingredient.unknownProvenance': entry(
        'Ingredient provenance unknown',
        'info',
        'The ingredient had no C2PA manifest.',
        'The ingredient can be listed as a source, but there is no signed provenance chain for it.',
        [
            'The source asset never had Content Credentials.',
            'Metadata was stripped before the ingredient was incorporated.',
            'The ingredient came from a system that does not write C2PA manifests.'
        ]
    ),
    'ingredient.claimSignature.validated': entry(
        'Ingredient claim signature reference hash matches',
        'info',
        'The hash of the ingredient\'s C2PA claim signature box matches the reference in the ingredient assertion.',
        'The signature box bytes are the ones the referring provenance chain expects. This is a hash match only — the ingredient signature itself is still subject to its own signature validation result, which can reject it.',
        ['Normal result for an intact signed ingredient.']
    ),
    'ingredient.hashedURI.mismatch': entry(
        'Ingredient reference hash mismatch',
        'error',
        'The hash of a referenced ingredient claim does not match the corresponding hashed URI in the referring claim.',
        'The ingredient provenance reference no longer points at the data that was originally signed.',
        [
            'An ingredient manifest was replaced or edited after incorporation.',
            'The ingredient assertion was copied incorrectly.',
            'Manifest data was corrupted.'
        ]
    ),
    'ingredient.manifest.missing': entry(
        'Ingredient manifest missing',
        'error',
        'The referenced ingredient C2PA manifest could not be found.',
        'The ingredient chain is incomplete, so the referenced provenance cannot be checked.',
        ['The ingredient metadata was removed or not embedded.', 'A remote ingredient manifest is unavailable.', 'The manifest store is corrupt.']
    ),
    'ingredient.manifest.mismatch': entry(
        'Ingredient manifest hash mismatch',
        'error',
        'The embedded ingredient manifest hash does not match the hash declared in the ingredient assertion.',
        'The ingredient provenance data changed after the referring claim was signed.',
        ['The ingredient manifest was edited or replaced.', 'The ingredient assertion references different bytes than were embedded.']
    ),
    'ingredient.claimSignature.missing': entry(
        'Ingredient claim signature missing',
        'error',
        'The claim signature referenced by an ingredient claim was not found.',
        'The ingredient provenance cannot be cryptographically verified.',
        ['The ingredient manifest is incomplete.', 'Its signature box was stripped or corrupted.']
    ),
    'ingredient.claimSignature.mismatch': entry(
        'Ingredient claim signature mismatch',
        'error',
        'The hash or signature validation for an ingredient\'s claim signature does not match the reference in the ingredient assertion.',
        'The ingredient signature is not the one the referring provenance chain expects.',
        ['The ingredient manifest or signature was altered.', 'The ingredient assertion references a different signed manifest.']
    ),

    'algorithm.unsupported': entry(
        'Unsupported signature algorithm',
        'warning',
        'The signature uses an algorithm this verifier cannot check, including ML-DSA post-quantum signatures until the engine supports them.',
        'This is not evidence that the file was tampered with. The verifier refused the algorithm, so the rolled-up status is invalid only because the signature could not be evaluated. Look for validation.unsupported_algorithm.',
        [
            'The manifest is signed with ML-DSA or another algorithm c2pa-rs does not implement yet.',
            'The COSE algorithm header is missing or not one of the algorithms this build accepts.',
        ]
    ),

    // CAWG identity assertion statuses emitted by c2pa-rs 0.92.2.
    'cawg.identity.cbor.invalid': entry(
        'CAWG identity CBOR invalid',
        'error',
        'The identity assertion CBOR could not be decoded as a valid CAWG identity structure.',
        'The identity assertion is malformed and cannot be used to establish a named actor.',
        ['The assertion bytes are corrupt.', 'A signing tool wrote an invalid identity assertion.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.identity.sig_type.unknown': entry(
        'Unknown CAWG identity credential type',
        'error',
        'The identity assertion uses a sig_type this verifier does not recognize.',
        'The credential type cannot be evaluated as either an X.509 credential or an identity claims aggregation credential.',
        ['The assertion uses a newer or vendor-specific CAWG credential type.', 'The sig_type string was written incorrectly.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.identity.pad.invalid': entry(
        'Invalid CAWG identity padding',
        'error',
        'The identity assertion padding does not meet the CAWG serialization requirements.',
        'The assertion is not well-formed even if its credential bytes can otherwise be read.',
        ['The assertion was serialized by a nonconforming or experimental signing implementation.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.identity.well-formed': entry(
        'CAWG identity well-formed',
        'info',
        'The identity assertion satisfies the structural requirements for its credential type.',
        'The identity data can be interpreted, but this result alone does not establish trust in the credential.',
        ['Normal result for a structurally valid CAWG identity assertion.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.identity.assertion.mismatch': entry(
        'CAWG identity assertion mismatch',
        'error',
        'The identity assertion does not correctly reference the expected C2PA assertion data.',
        'The binding between the identity assertion and the signed manifest assertions is broken.',
        ['The referenced assertion changed after the identity credential was created.', 'The identity assertion was copied from another manifest.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.identity.hard_binding_missing': entry(
        'CAWG identity hard binding missing',
        'error',
        'No valid hard-binding assertion is available for the identity assertion.',
        'The identity cannot be bound securely to the asset because the required asset hash reference is absent.',
        ['The manifest lacks the required hard-binding assertion.', 'The identity assertion references a hard binding that was removed.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.identity.assertion.duplicate': entry(
        'Duplicate CAWG identity assertions',
        'error',
        'Multiple identity assertions conflict in a way the CAWG rules do not permit.',
        'The verifier cannot determine a single unambiguous identity assertion binding.',
        ['A signing workflow wrote duplicate identity assertions.', 'Identity assertions were merged incorrectly.'],
        CAWG_IDENTITY_SPEC
    ),

    'cawg.ica.credential_valid': entry(
        'ICA credential valid',
        'info',
        'The identity claims aggregation credential signature, issuer trust, time evidence, validity window, and signer payload checks succeeded.',
        'The aggregated identity claims can be relied on according to the validator’s configured ICA trust policy.',
        ['Normal result for a valid identity claims aggregation credential.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.invalid_cose_sign1': entry(
        'Invalid ICA COSE signature structure',
        'error',
        'The identity claims aggregation signature is not a valid COSE_Sign1 structure.',
        'The credential cannot be decoded well enough to validate its signature.',
        ['The COSE bytes are corrupt.', 'A nonconforming issuer wrote the credential envelope incorrectly.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.invalid_alg': entry(
        'Invalid ICA signing algorithm',
        'error',
        'The ICA credential uses a missing, unknown, or unacceptable COSE signing algorithm.',
        'The verifier cannot validate the credential signature with the declared algorithm.',
        ['The issuer used an unsupported algorithm.', 'The COSE algorithm header is absent or malformed.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.invalid_content_type': entry(
        'Invalid ICA content type',
        'error',
        'The ICA COSE payload does not use the required verifiable-credential content type.',
        'The payload cannot be accepted as the expected identity claims aggregation credential.',
        ['The credential content type is missing or incorrect.', 'The wrong payload type was embedded.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.invalid_verifiable_credential': entry(
        'Invalid ICA verifiable credential',
        'error',
        'The ICA payload is not a valid W3C verifiable credential of the required identity claims aggregation type.',
        'The decoded payload cannot be interpreted as valid identity claims.',
        ['Required credential fields or types are missing.', 'The credential schema or context is wrong.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.invalid_issuer': entry(
        'Invalid ICA issuer',
        'error',
        'The ICA issuer identifier is malformed or cannot be used for verification.',
        'The verifier cannot resolve the issuer needed to validate the credential signature.',
        ['The issuer DID or URI is malformed.', 'The credential issuer was written incorrectly.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.did_unavailable': entry(
        'ICA issuer DID unavailable',
        'warning',
        'The issuer DID document could not be retrieved or resolved.',
        'The credential may be genuine, but verification could not complete because issuer key material was unavailable.',
        ['The DID resolver or network is unavailable.', 'The issuer DID no longer resolves.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.invalid_did_document': entry(
        'Invalid ICA issuer DID document',
        'error',
        'The resolved issuer DID document does not contain acceptable verification material.',
        'The issuer’s public key cannot be established from the DID document.',
        ['The DID document lacks a usable assertion method.', 'The DID document is malformed or uses unsupported key material.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.signature_mismatch': entry(
        'ICA signature mismatch',
        'error',
        'The ICA credential signature does not verify against the issuer key and payload.',
        'The credential or signature changed after issuance, or it was never correctly signed.',
        ['The verifiable credential payload was modified.', 'The wrong issuer key signed the credential.', 'The signature bytes are corrupt.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.time_stamp.validated': entry(
        'ICA time-stamp validated',
        'info',
        'The time-stamp on the identity claims aggregation credential is cryptographically consistent with the credential.',
        'The ICA credential has valid signed time evidence.',
        ['Normal result for a correctly time-stamped ICA credential.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.time_stamp.invalid': entry(
        'ICA time-stamp invalid',
        'warning',
        'The time-stamp on the identity claims aggregation credential is malformed or inconsistent.',
        'The credential cannot rely on that time-stamp as evidence of when it was signed.',
        ['The time-stamp token is malformed.', 'The token was copied from another credential.', 'The credential changed after time-stamping.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.valid_from.missing': entry(
        'ICA validFrom missing',
        'error',
        'The identity claims aggregation credential does not contain the required validFrom time.',
        'The verifier cannot determine when the credential became valid.',
        ['The issuer omitted the required validFrom field.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.valid_from.invalid': entry(
        'ICA validFrom invalid',
        'error',
        'The identity claims aggregation credential validFrom time is malformed or inconsistent with the signing time evidence.',
        'The credential cannot be accepted as valid for the claimed signing time.',
        ['validFrom is malformed.', 'The credential was used before its validFrom time.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.valid_until.invalid': entry(
        'ICA validUntil invalid',
        'error',
        'The identity claims aggregation credential validUntil time is malformed or inconsistent with the signing time evidence.',
        'The credential cannot be accepted as valid for the claimed signing time.',
        ['validUntil is malformed.', 'The credential was expired at the signing time.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.signer_payload.mismatch': entry(
        'ICA signer payload mismatch',
        'error',
        'The signer payload embedded in the ICA credential does not match the identity assertion being validated.',
        'The credential is bound to different assertion data and cannot establish identity for this manifest.',
        ['The credential was copied from another assertion.', 'Referenced assertions changed after the credential was issued.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.ica.untrusted_issuer': entry(
        'ICA issuer not trusted',
        'warning',
        'The ICA credential signature is valid, but the issuer is not recognized as trusted by the validator.',
        'The identity claims cannot be accepted as a trusted identity under the current trust configuration.',
        ['The issuer is not on the configured ICA trust list.', 'The validator has no trust configuration for this issuer.'],
        CAWG_IDENTITY_SPEC
    ),

    'cawg.x509.credential.trusted': entry(
        'CAWG X.509 credential trusted',
        'info',
        'The X.509 identity credential chains to or is explicitly present in the configured trust anchors.',
        'The identity credential issuer is trusted under the validator’s CAWG trust configuration.',
        ['Normal result for an identity credential issued by a trusted CAWG certificate chain.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.credential.untrusted': entry(
        'CAWG X.509 credential not trusted',
        'warning',
        'The X.509 identity credential is not listed in or chained to the configured trust anchors.',
        'The identity signature can still be valid, but the credential is not accepted as trusted identity evidence.',
        ['The credential is self-signed or uses a test certificate.', 'The issuing CA is absent from the CAWG trust configuration.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.credential.invalid': entry(
        'CAWG X.509 credential invalid',
        'error',
        'The X.509 identity credential cannot be parsed or fails certificate-chain validation.',
        'The identity credential cannot be used to validate the identity assertion.',
        ['The certificate chain is malformed or incomplete.', 'The certificate or chain is outside its validity period.', 'The chain fails certificate validation.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.signature.validated': entry(
        'CAWG X.509 identity signature validated',
        'info',
        'The X.509 identity signature verifies over the signer payload.',
        'The identity assertion is intact. This is distinct from whether the signing certificate is trusted.',
        ['Normal result for an intact X.509 identity assertion.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.signature.mismatch': entry(
        'CAWG X.509 identity signature mismatch',
        'error',
        'The X.509 identity signature does not verify over the signer payload.',
        'The identity assertion or signature changed after signing, or the signature was never correct.',
        ['The signer payload changed after the identity credential was created.', 'The identity assertion was copied or corrupted.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.signature.outside_validity': entry(
        'CAWG X.509 signature outside certificate validity',
        'error',
        'The identity signature time evidence falls outside the X.509 certificate validity window.',
        'The signature cannot be accepted as having been made while the credential was valid.',
        ['The certificate expired or was not yet valid at signing time.', 'The signing time or time-stamp is incorrect.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.time_stamp.malformed': entry(
        'CAWG X.509 time-stamp malformed',
        'warning',
        'The time-stamp token attached to the X.509 identity signature is malformed.',
        'The token cannot be used as reliable signing-time evidence.',
        ['The time-stamp bytes are corrupt or not a valid RFC 3161 token.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.time_stamp.mismatch': entry(
        'CAWG X.509 time-stamp mismatch',
        'warning',
        'The time-stamp token does not correspond to the identity signature payload.',
        'The token does not prove the signing time for this identity assertion.',
        ['The token was copied from another signature.', 'The identity payload changed after time-stamping.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.time_stamp.untrusted': entry(
        'CAWG X.509 time-stamp not trusted',
        'warning',
        'The time-stamp authority for the X.509 identity signature is not trusted by the validator.',
        'The time evidence may be cryptographically valid but is not trusted under the current configuration.',
        ['The time-stamp authority is absent from the configured trust list.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.time_stamp.validated': entry(
        'CAWG X.509 time-stamp validated',
        'info',
        'The time-stamp token attached to the X.509 identity signature is cryptographically valid.',
        'The token is internally consistent evidence about the identity signing time.',
        ['Normal result for a valid identity time-stamp.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.time_stamp.trusted': entry(
        'CAWG X.509 time-stamp trusted',
        'info',
        'The time-stamp authority for the X.509 identity signature is trusted by the validator.',
        'The identity signing-time evidence can be relied on according to the configured trust policy.',
        ['The signer used a trusted time-stamp authority.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.time_stamp.outside_validity': entry(
        'CAWG X.509 time-stamp outside validity',
        'warning',
        'The time-stamp token or signing time falls outside the applicable certificate validity window.',
        'The time evidence cannot establish signing during the credential’s valid lifetime.',
        ['The certificate expired before or became valid after the indicated signing time.', 'The time-stamp or certificate dates are inconsistent.'],
        CAWG_IDENTITY_SPEC
    ),
    'cawg.x509.algorithm.unsupported': entry(
        'Unsupported CAWG identity algorithm',
        'warning',
        'A CAWG identity signature uses an algorithm this verifier cannot check.',
        'The identity assertion could not be evaluated. This is not, by itself, evidence that the asset bytes were altered.',
        ['The identity credential uses an algorithm outside the algorithms this build accepts.']
    ),

    'manifest.multipleParents': entry(
        'Manifest has multiple parents',
        'error',
        'The manifest has more than one ingredient whose relationship is parentOf.',
        'The provenance graph is structurally ambiguous: a C2PA manifest may describe only one parent relationship.',
        ['A composition or export tool wrote multiple parentOf ingredients.', 'Ingredient relationships were hand-edited or merged incorrectly.']
    ),
};

// Unknown or future codes are explanation requests, not failures: return a
// conservative generic info entry so agents can still reason over the raw code.
export function explainValidationCode(code) {
    const normalized = typeof code === 'string' ? code.trim() : '';
    // Own-property lookup only: otherwise an inherited name like 'toString'
    // resolves to a function and skips the fallback below, returning an entry
    // with none of the required explanation fields.
    if (Object.hasOwn(VALIDATION_CODES, normalized)) {
        return { code: normalized, ...VALIDATION_CODES[normalized] };
    }
    return {
        code: normalized,
        title: 'Unknown validation code',
        severity: 'info',
        explanation: 'This validation code is not in the server\'s curated knowledge base.',
        what_it_means: 'Treat the raw validator explanation and surrounding validation state as authoritative. The code may be new, extension-specific, or uncommon.',
        common_causes: [
            'A newer c2pa-rs or C2PA specification version emitted a code this server has not curated yet.',
            'A vendor-specific or experimental extension emitted a nonstandard status code.'
        ],
    };
}
