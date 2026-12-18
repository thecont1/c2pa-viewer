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
        'Unsupported algorithm',
        'warning',
        'A cryptographic algorithm in the manifest is missing or unsupported in this verifier — a signature algorithm such as ML-DSA, or a hash algorithm named by an assertion.',
        'This is not evidence that the file was tampered with. The affected construction could not be evaluated: when it is the signature algorithm, the signature is neither validated nor refuted; when it is an assertion hash algorithm, that assertion\'s binding cannot be checked. Look for validation.unsupported_algorithm.',
        [
            'The manifest is signed with ML-DSA or another algorithm c2pa-rs does not implement yet.',
            'The COSE algorithm header is missing or not one of the algorithms this build accepts.',
            'An assertion names a hash algorithm this build does not implement.',
        ]
    ),

    // Malformed-manifest and structural statuses. Most are terminal for the
    // manifest: malformed CBOR/JSON or missing required members mean the
    // bytes cannot be the manifest the signer produced.
    'claim.malformed': entry(
        'Claim malformed',
        'error',
        'The claim does not conform to the required structure.',
        'The signed manifest header itself is not well-formed, so nothing in it can be relied on. The manifest is invalid.',
        ['The claim CBOR is missing required fields or carries wrong types.', 'The manifest was corrupted or written by a nonconforming tool.']
    ),
    'claim.cbor.invalid': entry(
        'Claim CBOR invalid',
        'error',
        'The claim could not be decoded as valid CBOR.',
        'The manifest bytes are not even parseable as the signed claim structure. The manifest is invalid.',
        ['Manifest corruption or truncation.', 'A non-C2PA box was misidentified as a claim.', 'A tool wrote malformed CBOR.']
    ),
    'claim.missing': entry(
        'Claim missing',
        'error',
        'A referenced claim could not be found in the manifest store.',
        'Validation cannot proceed for the missing manifest; any chain depending on it is broken.',
        ['The manifest store is incomplete or corrupted.', 'A referenced update or ingredient manifest was removed.']
    ),
    'claim.multiple': entry(
        'Multiple claims where one expected',
        'error',
        'More than one claim exists in a position where exactly one is required.',
        'The manifest store is ambiguous, so validation cannot determine which signed claim governs the asset.',
        ['Two C2PA manifest stores were merged into one asset.', 'A writer appended a second manifest instead of updating the first.']
    ),
    'claim.required.missing': entry(
        'Required claim missing',
        'error',
        'A claim required for validation is absent.',
        'A mandatory part of the signed provenance is not present, so the manifest cannot be validated.',
        ['The active manifest reference is dangling.', 'Manifest data was stripped or corrupted.']
    ),
    'claim.hardBindings.missing': entry(
        'Hard binding missing',
        'error',
        'The claim contains no hard binding to the asset bytes.',
        'Without a hard binding (such as a data hash over the asset), the manifest does not provably describe this file at all. The manifest cannot be accepted.',
        ['A nonconforming signing tool omitted the data-hash assertion.', 'The binding assertion was removed after signing.']
    ),
    'claimSignature.missing': entry(
        'Claim signature missing',
        'error',
        'The claim signature referenced by the manifest was not found.',
        'There is no signature to verify, so the manifest cannot be validated.',
        ['The signature box was stripped from the manifest store.', 'The manifest store is incomplete.']
    ),

    'assertion.cbor.invalid': entry(
        'Assertion CBOR invalid',
        'error',
        'An assertion could not be decoded as valid CBOR.',
        'One of the signed metadata blocks is not parseable. Depending on the assertion this can invalidate the whole manifest.',
        ['Assertion corruption or truncation.', 'A nonconforming tool wrote malformed CBOR.']
    ),
    'assertion.json.invalid': entry(
        'Assertion JSON invalid',
        'error',
        'A JSON assertion could not be parsed or does not match its required schema.',
        'The assertion content is not usable; validation treats the manifest as malformed.',
        ['The JSON is syntactically invalid.', 'Required members are missing or have wrong types.']
    ),
    'assertion.required.missing': entry(
        'Required assertion missing',
        'error',
        'An assertion required by the specification is absent from the claim.',
        'The manifest lacks mandatory signed metadata and cannot be accepted as conforming.',
        ['A nonconforming signing tool omitted a mandatory assertion.', 'The assertion was removed after signing without re-signing.']
    ),
    'assertion.undeclared': entry(
        'Undeclared assertion present',
        'error',
        'The manifest store contains an assertion that the claim does not reference.',
        'Unsigned or stray data is present in the manifest store; it must not be trusted as signed content, and its presence marks the manifest malformed.',
        ['A tool added an assertion without updating the claim.', 'Manifest stores were merged incorrectly.']
    ),
    'assertion.accessible': entry(
        'Assertion accessible',
        'info',
        'A referenced assertion is present and readable.',
        'Normal result confirming the assertion bytes are available for validation.',
        ['Normal result for an intact manifest.']
    ),
    'assertion.inaccessible': entry(
        'Assertion inaccessible',
        'error',
        'A referenced assertion could not be read.',
        'Signed metadata that validation depends on is unavailable, so the manifest cannot be fully validated.',
        ['The assertion bytes are missing or corrupted.', 'The manifest store layout is damaged.']
    ),
    'assertion.outsideManifest': entry(
        'Assertion outside manifest',
        'error',
        'An assertion was found outside the manifest it is claimed by.',
        'The manifest store layout violates the specification, so the data cannot be treated as signed content of this manifest.',
        ['A writer placed assertion boxes in the wrong container.', 'Manifest data was reassembled incorrectly.']
    ),
    'assertion.multipleHardBindings': entry(
        'Multiple hard bindings',
        'error',
        'The claim contains more than one hard binding assertion.',
        'Exactly one hard binding is allowed; ambiguity about which bytes the manifest describes makes the manifest invalid.',
        ['A nonconforming signer wrote duplicate binding assertions.', 'Two manifests were merged into one claim.']
    ),
    'assertion.metadata.disallowed': entry(
        'Assertion metadata disallowed',
        'error',
        'An assertion carries metadata fields the specification does not allow on it.',
        'The assertion does not conform to its schema, so the manifest is malformed.',
        ['A writer added assertion metadata to an assertion type that forbids it.']
    ),
    'assertion.selfRedacted': entry(
        'Claim redacted its own assertion',
        'error',
        'The claim attempts to redact an assertion within its own manifest, which the specification prohibits — redaction may only target assertions of earlier manifests.',
        'The prohibited target makes the redaction itself invalid, whatever the assertion contains — even an optional one.',
        ['A signing or redaction tool targeted an assertion in the same claim instead of one in a parent manifest.']
    ),
    'assertion.notRedacted': entry(
        'Assertion not redacted as required',
        'error',
        'An assertion that should have been redacted is still present.',
        'The update manifest claims a redaction that was not actually performed, so the manifests disagree.',
        ['A redaction step failed or was skipped.', 'The redacted assertion was restored by a later writer.']
    ),
    'assertion.hardBinding.redacted': entry(
        'Hard binding redacted',
        'error',
        'The hard binding assertion was redacted, which is never permitted.',
        'Without its hard binding the manifest no longer proves it describes this asset. The manifest is invalid.',
        ['A redaction tool incorrectly targeted the binding assertion.']
    ),

    'assertion.action.malformed': entry(
        'Actions assertion malformed',
        'error',
        'A c2pa.actions assertion does not conform to its schema.',
        'The signed editing history cannot be parsed. The manifest is treated as malformed.',
        ['Action entries are missing required fields or use wrong types.', 'A relatedAssertions reference is malformed or resolves to a forbidden assertion type.']
    ),
    'assertion.action.ingredientMismatch': entry(
        'Action ingredient mismatch',
        'error',
        'An action references ingredients that do not match the ingredients declared in the claim.',
        'The signed history is internally inconsistent, so it cannot be trusted as an accurate account.',
        ['Ingredients were added or removed without updating the actions assertion.', 'The manifest was assembled from mismatched parts.']
    ),
    'assertion.action.redacted': entry(
        'Actions assertion redacted',
        'error',
        'The actions assertion itself was redacted, which the C2PA specification prohibits: c2pa.actions and c2pa.actions.v2 assertions shall not be redacted, and the claim is rejected.',
        'The signed editing history was removed wholesale in a way the specification does not permit — the claim cannot be validated at all.',
        ['A redaction tool or pipeline stripped the entire actions assertion rather than redacting individual action entries.']
    ),
    'assertion.action.redactionMismatch': entry(
        'Action redaction mismatch',
        'error',
        'A redacted action does not match the action it claims to replace.',
        'The redaction chain is inconsistent, so the editing history cannot be trusted.',
        ['The redaction referenced the wrong action instance.', 'Actions were reordered or rewritten after redaction.']
    ),
    'assertion.action.softBindingMissing': entry(
        'Action soft binding missing',
        'warning',
        'An action that requires a soft binding reference does not carry one.',
        'The action cannot be tied to the content it describes as strongly as the specification requires.',
        ['A nonconforming tool recorded a content-dependent action without its binding.']
    ),

    'assertion.dataHash.malformed': entry(
        'Data hash assertion malformed',
        'error',
        'The c2pa.hash.data assertion does not conform to its schema.',
        'The hard binding to the asset bytes cannot be evaluated, so the manifest cannot be validated.',
        ['The assertion is missing hash values or exclusion ranges.', 'A nonconforming tool wrote the binding incorrectly.']
    ),
    'assertion.dataHash.additionalExclusionsPresent': entry(
        'Data hash coverage is limited',
        'warning',
        'The data hash assertion excludes byte ranges beyond the minimum set — exclusions the specification permits a signer to declare.',
        'Parts of the asset are outside the signed hash coverage, so changes there would not be detected. The binding still covers everything within its declared ranges.',
        ['The signer excluded regions of the file that are expected to change, such as metadata sections a camera or editor rewrites.']
    ),
    'assertion.bmffHash.match': entry(
        'BMFF hash matches',
        'info',
        'The hash over the covered BMFF boxes matches the binding assertion.',
        'The covered media boxes are unchanged since signing.',
        ['Normal result for an intact BMFF asset.']
    ),
    'assertion.bmffHash.mismatch': entry(
        'BMFF hash mismatch',
        'error',
        'The hash over the covered BMFF boxes does not match the binding assertion.',
        'The media content changed after signing; the manifest no longer describes these bytes.',
        ['The media was re-encoded or edited after signing.', 'The manifest was copied onto different content.']
    ),
    'assertion.bmffHash.malformed': entry(
        'BMFF hash assertion malformed',
        'error',
        'The c2pa.hash.bmff assertion does not conform to its schema.',
        'The hard binding for this BMFF asset cannot be evaluated.',
        ['Required exclusion or box specifications are missing or wrong-typed.']
    ),
    'assertion.bmffHash.additionalExclusionsPresent': entry(
        'BMFF hash coverage is limited',
        'warning',
        'The BMFF hash assertion excludes boxes beyond the minimum set — exclusions the specification permits a signer to declare.',
        'Some boxes are outside the signed hash coverage, so changes there would not be detected. The binding still covers everything within its declared ranges.',
        ['The signer excluded boxes that are expected to change in transit.']
    ),
    'assertion.boxesHash.match': entry(
        'Boxes hash matches',
        'info',
        'The general box hash over the covered boxes matches the binding assertion.',
        'The covered byte ranges are unchanged since signing.',
        ['Normal result for an intact asset.']
    ),
    'assertion.boxesHash.mismatch': entry(
        'Boxes hash mismatch',
        'error',
        'The general box hash does not match the binding assertion.',
        'Covered content changed after signing; the manifest no longer describes these bytes.',
        ['The file was edited or rewritten after signing.', 'The manifest was copied onto different content.']
    ),
    'assertion.boxesHash.malformed': entry(
        'Boxes hash assertion malformed',
        'error',
        'The c2pa.hash.boxes assertion does not conform to its schema.',
        'The hard binding cannot be evaluated.',
        ['Box or range specifications are missing or wrong-typed.']
    ),
    'assertion.boxesHash.additionalExclusionsPresent': entry(
        'Boxes hash coverage is limited',
        'warning',
        'The boxes hash assertion excludes ranges beyond the minimum set — exclusions the specification permits a signer to declare.',
        'Some byte ranges are outside the signed hash coverage, so changes there would not be detected. The binding still covers everything within its declared ranges.',
        ['The signer excluded regions that are expected to change in transit.']
    ),
    'assertion.boxesHash.unknownBox': entry(
        'Unknown box in hash coverage',
        'warning',
        'The boxes hash covers or references a box type this validator does not know.',
        'Validation cannot fully confirm the binding layout, though the hash itself may still match.',
        ['The asset uses a newer or vendor-specific box structure.']
    ),
    'assertion.collectionHash.match': entry(
        'Collection hash matches',
        'info',
        'The hash over the asset collection matches the binding assertion.',
        'All members of the collection are unchanged since signing.',
        ['Normal result for an intact collection asset.']
    ),
    'assertion.collectionHash.mismatch': entry(
        'Collection hash mismatch',
        'error',
        'The hash over the asset collection does not match the binding assertion.',
        'One or more collection members changed after signing.',
        ['A member of the collection was edited, added, or removed after signing.']
    ),
    'assertion.collectionHash.malformed': entry(
        'Collection hash assertion malformed',
        'error',
        'The c2pa.hash.collection assertion does not conform to its schema.',
        'The hard binding for the collection cannot be evaluated.',
        ['Member descriptions are missing or wrong-typed.']
    ),
    'assertion.collectionHash.incorrectFileCount': entry(
        'Collection file count incorrect',
        'error',
        'The number of files in the collection does not match the binding assertion.',
        'The collection changed membership after signing, so the binding cannot hold.',
        ['Files were added to or removed from the collection.']
    ),
    'assertion.collectionHash.invalidURI': entry(
        'Collection member URI invalid',
        'error',
        'A collection member URI in the binding assertion is invalid.',
        'The binding cannot be evaluated for that member.',
        ['A writer recorded malformed member references.']
    ),
    'assertion.ingredient.malformed': entry(
        'Ingredient assertion malformed',
        'error',
        'An ingredient assertion does not conform to its schema.',
        'The ingredient reference cannot be parsed, so the provenance chain through it cannot be validated.',
        ['Required ingredient fields are missing or wrong-typed.', 'A nonconforming tool wrote the ingredient assertion.']
    ),
    'assertion.timestamp.malformed': entry(
        'Assertion time-stamp malformed',
        'error',
        'A time-stamp associated with an assertion is malformed.',
        'The time evidence for that assertion cannot be used.',
        ['The time-stamp token is corrupted or not a valid RFC 3161 token.']
    ),

    'hashedURI.mismatch': entry(
        'Reference hash mismatch',
        'error',
        'The hash of a referenced object does not match the declaring hashed URI.',
        'Referenced signed data changed after signing or the reference points at the wrong bytes.',
        ['The referenced data was edited or replaced.', 'Manifest data was corrupted.']
    ),
    'hashedURI.missing': entry(
        'Referenced object missing',
        'error',
        'An object referenced by a hashed URI could not be found.',
        'Part of the signed data is absent, so validation cannot complete for it.',
        ['The manifest store is incomplete.', 'A referenced resource was removed.']
    ),

    'manifest.inaccessible': entry(
        'Manifest inaccessible',
        'error',
        'The manifest bytes could not be read from the asset.',
        'Validation cannot start because the manifest store itself is unreadable.',
        ['The JUMBF structure is corrupted or truncated.', 'The asset container is damaged.']
    ),
    'manifest.compressed.invalid': entry(
        'Compressed manifest invalid',
        'error',
        'A compressed manifest could not be decompressed or does not match its declared structure.',
        'The manifest cannot be read in its compressed form.',
        ['The compressed bytes are corrupted.', 'The compression parameters are wrong.']
    ),
    'manifest.update.invalid': entry(
        'Update manifest invalid',
        'error',
        'An update manifest does not satisfy the rules for update manifests.',
        'The update cannot be accepted, so the provenance chain it extends is not valid as presented.',
        ['The update modifies fields updates may not modify.', 'The update structure violates the specification.']
    ),
    'manifest.update.wrongParents': entry(
        'Update manifest wrong parents',
        'error',
        'An update manifest declares parent relationships inconsistent with the chain it extends.',
        'The update does not attach to the provenance chain correctly.',
        ['The update was written against a different base manifest.', 'Parent references were corrupted.']
    ),
    'manifest.timestamp.invalid': entry(
        'Manifest time-stamp invalid',
        'error',
        'The time-stamp on the manifest is not valid.',
        'The signing-time evidence cannot be relied on; without it, certificate validity at signing time cannot be established.',
        ['The time-stamp token is corrupted or does not match the claim.', 'The time-stamping authority response was malformed.']
    ),
    'manifest.timestamp.wrongParents': entry(
        'Time-stamp wrong parents',
        'error',
        'A manifest time-stamp is inconsistent with the parent chain ordering.',
        'The time evidence conflicts with the provenance structure, which is a tampering signal.',
        ['Time-stamps were copied between manifests.', 'The chain was reassembled incorrectly.']
    ),
    'manifest.unknownProvenance': entry(
        'Manifest provenance unknown',
        'info',
        'No provenance information is available for this manifest.',
        'Informational result used where a chain cannot be established.',
        ['The asset or ingredient never had Content Credentials.']
    ),
    'manifest.unreferenced': entry(
        'Manifest unreferenced',
        'warning',
        'A manifest in the store is not referenced by the active provenance chain.',
        'Extra signed data is present but plays no role in the asset provenance; it should not be treated as describing this asset.',
        ['An older manifest was left behind after an update.', 'Manifest stores were merged.']
    ),

    'signingCredential.invalid': entry(
        'Signing credential invalid',
        'error',
        'The signing certificate chain is itself invalid.',
        'The credential cannot be used for validation at all — independent of trust-list membership. The signature cannot be accepted.',
        ['The certificate chain is broken, mis-issued, or fails X.509 validation.', 'Required certificate extensions are missing or wrong.']
    ),
    'signingCredential.ocsp.skipped': entry(
        'Revocation check skipped',
        'info',
        'No revocation check was performed for the signing credential.',
        'Nothing is known about revocation either way. This API never performs live OCSP fetching, so this is the expected state; treat revocation as not checked.',
        ['Normal result when validation runs without live revocation checking.', 'No OCSP staple or certificate-status assertion was embedded in the signature.']
    ),
    'signingCredential.ocsp.notRevoked': entry(
        'Credential not revoked',
        'info',
        'Revocation evidence indicates the signing credential was not revoked.',
        'An embedded OCSP staple or certificate-status assertion attested the credential as good at its time.',
        ['The signer embedded a positive OCSP response in the signature.']
    ),
    'signingCredential.ocsp.revoked': entry(
        'Credential revoked',
        'error',
        'Revocation evidence indicates the signing credential has been revoked.',
        'The signer\'s credential was withdrawn. Signatures made after revocation cannot be trusted, and the manifest should be treated as invalid.',
        ['The certificate was revoked by its issuer, for example after key compromise.']
    ),
    'signingCredential.ocsp.unknown': entry(
        'Revocation status unknown',
        'warning',
        'Revocation evidence exists but the credential\'s status could not be determined.',
        'The revocation check was inconclusive; treat the credential as neither confirmed good nor confirmed revoked.',
        ['The OCSP responder returned an unknown status.', 'The embedded evidence does not cover this certificate.']
    ),
    'signingCredential.ocsp.inaccessible': entry(
        'Revocation information inaccessible',
        'warning',
        'Revocation information could not be retrieved or read.',
        'The revocation check could not complete; treat the credential\'s revocation state as undetermined.',
        ['The OCSP responder or status source was unreachable or unreadable at validation time.']
    ),

    'timeStamp.malformed': entry(
        'Time-stamp malformed',
        'error',
        'The time-stamp token is not a well-formed RFC 3161 token.',
        'No signing-time evidence can be derived from it.',
        ['The token is corrupted or truncated.', 'A non-time-stamp payload was embedded in the time-stamp position.']
    ),
    'timeStamp.outsideValidity': entry(
        'Time-stamp outside TSA certificate validity',
        'error',
        'The time-stamp time falls outside the validity period of the time-stamping authority\'s own certificate — a different certificate from the claim signer\'s, which may be entirely valid.',
        'The verifier cannot use this token as evidence of when signing happened; the time-stamp is discarded as untrustworthy time evidence.',
        ['The TSA certificate was expired or not yet valid at the stamped time.', 'The token was backdated or the TSA clock is inconsistent with its certificate window.']
    ),
    'timeStamp.untrusted': entry(
        'Time-stamp not trusted',
        'warning',
        'The time-stamping authority is not on the validator\'s time-stamp trust list.',
        'The time-stamp may be cryptographically valid, but the validator cannot confirm the authority is a recognized trusted time source.',
        ['The signer used a test or private time-stamping authority.', 'The time-stamp trust list is narrower than the signer ecosystem.']
    ),
    'timeOfSigning.insideValidity': entry(
        'Signing time inside validity',
        'info',
        'The signing time evidence falls inside the signing credential\'s validity period.',
        'The signature was created while the certificate was supposed to be valid.',
        ['Normal result for a correctly time-stamped signature.']
    ),

    'algorithm.deprecated': entry(
        'Deprecated algorithm',
        'warning',
        'The signature uses an algorithm the specification has deprecated.',
        'The signature can still verify, but the algorithm is no longer recommended and may become unsupported.',
        ['The asset was signed before the algorithm was deprecated.']
    ),
    'general.error': entry(
        'General validation error',
        'error',
        'Validation failed with an error that has no more specific status code.',
        'The manifest could not be validated; inspect the raw validator explanation for details.',
        ['An internal validation failure or an unexpected manifest structure.']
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
        'Duplicate reference inside a CAWG identity assertion',
        'error',
        'One identity assertion lists the same assertion reference more than once.',
        'The identity assertion cannot be evaluated unambiguously while it references the same target twice.',
        ['The signing tool wrote the same assertion reference twice inside one identity assertion — correct the repeated reference in the signing workflow.'],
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
