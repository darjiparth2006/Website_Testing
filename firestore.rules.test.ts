import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Security Rules Structural & Dirty-Dozen Invariant Verification Suite
 * Validates firestore.rules against the Eight Pillars and firebase-blueprint.json.
 */
const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const blueprintPath = path.resolve(process.cwd(), 'firebase-blueprint.json');

const rulesText = fs.readFileSync(rulesPath, 'utf-8');
const blueprint = JSON.parse(fs.readFileSync(blueprintPath, 'utf-8'));

// 1. Verify default-deny safety net is first match block
assert.match(rulesText, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);

// 2. Verify every collection in firebase-blueprint.json has an explicit match block
const collectionPaths = Object.keys(blueprint.firestore || {});
for (const colPath of collectionPaths) {
  const escaped = colPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(rulesText, new RegExp(`match\\s+${escaped}`), `Missing match block for ${colPath}`);
}

// 3. Verify no blanket isSignedIn() list or read rules exist
assert.doesNotMatch(rulesText, /allow\s+(read|list):\s*if\s+isSignedIn\(\)\s*;/);

// 4. Verify isEmailVerified() enforcement
assert.match(rulesText, /request\.auth\.token\.email_verified\s*==\s*true/);

// 5. Verify terminal state lock on scanRuns
assert.match(rulesText, /!\(existing\(\)\.status in \['completed', 'failed', 'cancelled'\]\)/);

// 6. Verify immutable outcome collections deny updates
for (const immutableCol of ['testCases', 'testResults', 'bugFindings', 'evidence', 'reportVersions', 'reportChatMessages']) {
  const blockMatch = rulesText.match(new RegExp(`match\\s+/${immutableCol}/\\{[^}]+\\}[\\s\\S]*?allow update:\\s*if\\s*false;`));
  assert.ok(blockMatch, `${immutableCol} must deny client updates`);
}

// 7. Verify reportVersions stores bounded contentJson string instead of nested arrays
assert.match(
  rulesText,
  /function\s+isValidReportVersion\(data\)[\s\S]*?data\.contentJson\s+is\s+string\s+&&\s+data\.contentJson\.size\(\)\s*>=\s*2\s+&&\s+data\.contentJson\.size\(\)\s*<=\s*700000/,
);

console.log('ALL_FIRESTORE_RULES_INVARIANTS_VERIFIED');
