// sha256 of every fixtures/*.jpg — the sandbox corpus for c2pa_test_ keys.
// Test keys may ONLY verify assets whose bytes hash to one of these values.
//
// Regenerate when the fixture corpus changes:
//   bun -e 'import {readdirSync,readFileSync} from "node:fs";
//     import {createHash} from "node:crypto";
//     for (const f of readdirSync("fixtures").filter(f=>f.endsWith(".jpg")).sort())
//       console.log(createHash("sha256").update(readFileSync(`fixtures/${f}`)).digest("hex"), f)'
// (corpus: A, C, C_with_CAWG_data, DSCF9243, chain, cloud, gps, ingredient-related, modern-ai, signed-gps, softbinding, tampered, watermarked-stripped, watermarked)

export const SANDBOX_SHA256 = new Set([
    'f999fd78bfe8a83c96e468a078830ba94485bc1bc6fd086fb94a43bd29dd0f23', // A.jpg
    '4cbac1af485155f878d12a610da851c2938f2ce886189c61d9da7a0a43bd00b5', // C.jpg
    'fa0b257c863cb5b367135a017813ce0c1fbfc690a03e94acdd047c25c2d1ed46', // C_with_CAWG_data.jpg
    '858bee16e500c6ad4d048391e53ab57a6e5622f0affab5a83360176334ecaebf', // DSCF9243.jpg
    '81199f2d808520e53eaca05e74f3e2a331736c8d392f55ff8a010b35d1eb0b6e', // chain.jpg
    'e6ad9f51be5bb83f137322a3f260b5881738e3528aee208727e75b6daaba6092', // cloud.jpg
    'c1a9e63e4a590eb01546374aaf9049aded362cf7ab39473368fe8f0801a25856', // gps.jpg
    '057fc3a8ef83c7eb56761a3e92759885f2f58d639f0de50f14fcce5bc3c3b495', // ingredient-related.jpg
    'c524b8aff5e8f7dce644f4a5c7a81fa57cc0908845ab9e329592d2e7d9ee52c5', // modern-ai.jpg
    '3c00ad8d82d729ec3e70de5e34a79d8e42875fca4090c856ec1d722830e9dfad', // signed-gps.jpg
    '2238a817723e6a04ca827cba70cd1ccfbf801acf7079b30ce3a63fa4ce3cbba7', // softbinding.jpg
    '685f300547ac0e06ac7a9967849edde02a58ec51fc2125b39dbbf0f4b611fbd4', // tampered.jpg
    '74f64425fda0f3b134a20bdd04665bc8ec91a8204c57928a7d7267e14be98cc9', // watermarked-stripped.jpg
    '4871a1c7c20217be1df84317b1828cfca0aa69ced1ecc22927edac80bee3603c', // watermarked.jpg
]);
