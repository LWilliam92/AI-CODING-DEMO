const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const ISSUE_TITLE = process.env.ISSUE_TITLE || "";
const ISSUE_BODY = process.env.ISSUE_BODY || "";
const ISSUE_NUMBER = process.env.ISSUE_NUMBER || "";
const BASE_BRANCH = process.env.BASE_BRANCH || "main";
const REPO_OWNER = process.env.REPO_OWNER;
const REPO_NAME = process.env.REPO_NAME;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

function sanitizeBranchName(text) {
  return text
    .toLowerCase()
    .replace(/^\[ai\]\s*/i, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 50);
}

function extractFirstJsonObject(text) {
  const start = text.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (depth === 0) {
      return text.slice(start, i + 1);
    }
  }

  return null;
}

async function callClaude() {
  if (!ANTHROPIC_API_KEY) {
    throw new Error("Missing ANTHROPIC_API_KEY (set it as a GitHub Actions secret)");
  }

  const prompt = `
You are a senior software engineer.

Repository task:
Issue title: ${ISSUE_TITLE}
Issue body:
${ISSUE_BODY}

Return STRICT JSON only with this shape:
{
  "branchName": "ai/example-branch",
  "commitMessage": "feat: example",
  "prTitle": "feat: example",
  "prBody": "Summary of changes",
  "files": [
    {
      "path": "src/example.js",
      "content": "full file content"
    }
  ]
}

Rules:
- Only make minimal changes needed for the issue
- Return full file content, not diffs
- No markdown fences
`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 3000,
      messages: [{ role: "user", content: prompt }]
    })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Claude API error: ${res.status} ${text}`);
  }

  const data = await res.json();
  const rawText = data.content?.[0]?.text || "";

  try {
    return JSON.parse(rawText);
  } catch {
    const extracted = extractFirstJsonObject(rawText);
    if (!extracted) {
      throw new Error(`Claude returned non-JSON output: ${rawText.slice(0, 500)}`);
    }
    return JSON.parse(extracted);
  }
}

function writeFiles(files) {
  for (const file of files) {
    const fullPath = path.join(process.cwd(), file.path);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, file.content, "utf8");
  }
}

async function createPullRequest(title, body, head, base) {
  const res = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/pulls`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ title, body, head, base })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub PR error: ${res.status} ${text}`);
  }

  return res.json();
}

async function commentOnIssue(body) {
  const res = await fetch(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/issues/${ISSUE_NUMBER}/comments`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ body })
    }
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub issue comment error: ${res.status} ${text}`);
  }
}

(async () => {
  if (!REPO_OWNER || !REPO_NAME) throw new Error("Missing REPO_OWNER or REPO_NAME");
  if (!GITHUB_TOKEN) throw new Error("Missing GITHUB_TOKEN");

  const ai = await callClaude();
  const branchName = ai.branchName || `ai/${sanitizeBranchName(ISSUE_TITLE)}`;

  execSync('git config user.name "github-actions[bot]"');
  execSync('git config user.email "41898282+github-actions[bot]@users.noreply.github.com"');

  execSync(`git checkout "${BASE_BRANCH}"`);
  execSync(`git checkout -b "${branchName}"`);

  writeFiles(ai.files || []);

  execSync("git add .");
  execSync(`git commit -m "${(ai.commitMessage || "feat: ai change").replace(/\"/g, '\\\"')}"`);
  execSync(`git push origin "${branchName}"`);

  const pr = await createPullRequest(
    ai.prTitle || ISSUE_TITLE.replace(/^\[AI\]\s*/i, ""),
    ai.prBody || `Auto-generated from issue #${ISSUE_NUMBER}`,
    branchName,
    BASE_BRANCH
  );

  await commentOnIssue(`AI PR created: ${pr.html_url}`);
})();
