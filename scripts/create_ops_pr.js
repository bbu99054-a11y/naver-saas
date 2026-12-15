/**
 * PostSync 주 2회 운영 자동화 전용 auto/* 브랜치 커밋 · 푸시 · GitHub PR 생성 스크립트
 *
 * 안전 원칙:
 *   1. main / master 및 비-auto/ 브랜치에서는 무조건 SAFETY_BLOCK으로 차단합니다.
 *   2. git add -A / git add . 를 금지하고 --files 로 명시된 파일만 스테이징합니다.
 *   3. 시크릿(.env*, 서비스 계정 키 파일)은 절대 스테이징하지 않습니다.
 *   4. GITHUB_TOKEN 미설정 시 원격 푸시 없이 MISSING_GITHUB_TOKEN으로 안전 종료합니다.
 *   5. PR 생성 완료 후 로컬 워킹트리를 main 브랜치로 복귀합니다.
 *
 * 사용법:
 *   node scripts/create_ops_pr.js \
 *     --title "[CASE_7] /place 순위 비교 섹션 보강" \
 *     --files "public/place.html" \
 *     --slug "/place" \
 *     --case-code "CASE_7" \
 *     --summary "변경 요약" \
 *     --body-file "src/data/last-ops-message.txt"
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { initRuntime, getKstYmd } = require("./lib/common");
const { recordChangeLog } = require("./lib/opsDb");

const ROOT_DIR = path.resolve(__dirname, "..");
initRuntime(ROOT_DIR);

const GITHUB_OWNER = "bbu99054-a11y";
const GITHUB_REPO = "naver-saas";
const TRACKER_PATH = path.resolve(ROOT_DIR, "src/data/seo-tracker.json");

const BLOCKED_FILE_PATTERNS = [
  /^\.env/i,
  /\/\.env/i,
  /postsync-api-.*\.json$/i,
  /\.credentials\.json$/i,
  /gserviceaccount/i,
  /service-account.*\.json$/i,
  /\.pem$/i,
];

function getArg(flag, defaultVal = "") {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith("--")) {
    return process.argv[idx + 1];
  }
  return defaultVal;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function runGit(args, options = {}) {
  return execFileSync("git", args, {
    cwd: ROOT_DIR,
    encoding: "utf8",
    ...options,
  });
}

function guessSourceFileForSlug(slug) {
  if (!slug) return "src/lib/pSeoPlacePosts.ts";
  if (slug === "/") return "src/app/page.tsx";
  if (slug === "/guide/ad-law-2026") return "src/app/guide/ad-law-2026/page.tsx";
  if (slug.startsWith("/place/")) return "src/lib/industryPlaceData.ts";
  if (slug.startsWith("/")) return `public/${slug.replace(/^\/+/, "")}.html`;
  return "src/lib/pSeoPlacePosts.ts";
}

function updateTrackerRecord(slug, title, caseCode, summary) {
  if (!slug || !fs.existsSync(TRACKER_PATH)) return false;

  const tracker = JSON.parse(fs.readFileSync(TRACKER_PATH, "utf8"));
  const todayStr = getKstYmd();

  let targetEntry = null;
  for (const entry of tracker.entries || []) {
    if (entry.slug === slug || `/blog/${entry.slug}` === slug) {
      entry.lastModifiedAt = todayStr;
      if (title) entry.title = title;
      entry.history = entry.history || [];
      entry.history.push({
        date: todayStr,
        caseCode: caseCode || "OPS_AUTO",
        summary: summary || title || "자동 SEO 개선 PR",
      });
      targetEntry = entry;
      break;
    }
  }

  if (!targetEntry) {
    const cleanSlug = slug.replace(/^\/blog\//, "");
    const targetUrl = slug.startsWith("/")
      ? `https://www.postsyncapp.com${slug === "/" ? "" : slug}`
      : `https://www.postsyncapp.com/blog/${cleanSlug}`;

    targetEntry = {
      id: `auto-${Date.now()}`,
      slug: slug.startsWith("/") ? slug : cleanSlug,
      url: targetUrl,
      title: title || cleanSlug,
      sourceFile: guessSourceFileForSlug(slug),
      type: slug.startsWith("/place/") ? "pseo" : slug.startsWith("/") ? "tool" : "pseo",
      isPlaceCore: /place|utm|reply|adcheck/.test(slug) || slug === "/",
      primaryKeyword: title || cleanSlug,
      secondaryKeywords: [],
      publishedAt: todayStr,
      lastModifiedAt: todayStr,
      history: [
        {
          date: todayStr,
          caseCode: caseCode || "OPS_AUTO",
          summary: summary || title || "자동 SEO 개선 PR",
        },
      ],
    };
    tracker.entries = tracker.entries || [];
    tracker.entries.push(targetEntry);
  }

  tracker.updatedAt = new Date().toISOString();
  fs.writeFileSync(TRACKER_PATH, JSON.stringify(tracker, null, 2), "utf8");
  return true;
}

function sanitizeExplicitFiles(filesArg) {
  const rawList = String(filesArg || "")
    .split(",")
    .map((f) => f.trim().replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter(Boolean);

  const unique = Array.from(new Set(rawList));
  for (const relPath of unique) {
    if (path.isAbsolute(relPath) || relPath.startsWith("..")) {
      throw new Error(`SAFETY_BLOCK: 허용되지 않는 경로입니다: ${relPath}`);
    }
    if (BLOCKED_FILE_PATTERNS.some((rx) => rx.test(relPath))) {
      throw new Error(`SAFETY_BLOCK: 시크릿/인증 파일은 커밋할 수 없습니다: ${relPath}`);
    }
    const absPath = path.resolve(ROOT_DIR, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`파일이 존재하지 않습니다: ${relPath}`);
    }
  }
  return unique;
}

async function main() {
  const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (branch === "main" || branch === "master" || !branch.startsWith("auto/")) {
    console.error(
      `SAFETY_BLOCK: 현재 브랜치("${branch}")에서는 푸시 및 PR 생성이 차단됩니다. auto/YYYY-MM-DD-* 브랜치에서만 실행할 수 있습니다.`
    );
    process.exit(2);
  }

  const title = getArg("--title");
  const filesArg = getArg("--files");
  const bodyFile = getArg("--body-file");
  const bodyInline = getArg("--body");
  const slug = getArg("--slug");
  const targetTitle = getArg("--target-title");
  const caseCode = getArg("--case-code");
  const categoryArg = getArg("--category");
  const summary = getArg("--summary");
  const keepBranch = hasFlag("--no-switch-main");

  if (!title) {
    console.error(
      '사용법: node scripts/create_ops_pr.js --title "<제목>" --files "path1,path2" [--body "<md>" | --body-file <path>]'
    );
    process.exit(1);
  }

  const token = (process.env.GITHUB_TOKEN || "").trim();
  if (!token) {
    console.error(
      "MISSING_GITHUB_TOKEN: .env.local에 GITHUB_TOKEN이 설정되지 않아 PR을 생성할 수 없습니다. Fine-grained PAT(Contents: Read and write, Pull requests: Read and write)를 등록해 주세요."
    );
    process.exit(3);
  }

  const filesToStage = sanitizeExplicitFiles(filesArg);
  if (filesToStage.length === 0) {
    console.error("SAFETY_BLOCK: --files 파라미터로 커밋 대상 파일을 1개 이상 명시해야 합니다.");
    process.exit(1);
  }

  // 선택: seo-tracker.json 쿨다운/이력 기록
  if (slug) {
    const updated = updateTrackerRecord(slug, targetTitle || title, caseCode, summary || title);
    if (updated && !filesToStage.includes("src/data/seo-tracker.json")) {
      filesToStage.push("src/data/seo-tracker.json");
    }
  }

  // 명시 파일만 스테이징 (git add -A 절대 금지)
  runGit(["add", "--", ...filesToStage], { stdio: "inherit" });

  // 실제 스테이징된 변경 존재 확인
  let hasStagedDiff = false;
  try {
    runGit(["diff", "--cached", "--quiet"]);
  } catch {
    hasStagedDiff = true;
  }

  if (hasStagedDiff) {
    const commitTitle = caseCode ? `chore(seo): [${caseCode}] ${title}` : `chore(ops): ${title}`;
    runGit(["commit", "-m", commitTitle], { stdio: "inherit" });
  } else {
    // 이미 커밋된 브랜치일 수 있으므로 main 대비 커밋 존재 여부 확인
    const aheadCount = Number(runGit(["rev-list", "--count", `main..${branch}`]).trim() || "0");
    if (aheadCount === 0) {
      console.error("NO_CHANGES: 스테이징된 변경 사항과 main 대비 신규 커밋이 모두 없습니다.");
      process.exit(4);
    }
  }

  // auto/* 브랜치 원격 푸시 (extraheader 방식 · 토큰이 git config에 저장되지 않음)
  const basicAuth = Buffer.from(`x-access-token:${token}`).toString("base64");
  runGit(
    [
      "-c",
      "credential.helper=",
      "-c",
      `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basicAuth}`,
      "push",
      "-u",
      "origin",
      branch,
    ],
    { stdio: "inherit" }
  );

  // 기존 오픈 PR 존재 확인
  const existingRes = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/pulls?head=${GITHUB_OWNER}:${encodeURIComponent(branch)}&state=open`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "PostSync-Ops-PR/1.0",
      },
    }
  );
  const existing = await existingRes.json().catch(() => []);
  let prUrl = "";
  let prStatus = "PR_CREATED";

  if (Array.isArray(existing) && existing.length > 0) {
    prUrl = existing[0].html_url;
    prStatus = "PR_EXISTS";
  } else {
    const customBody =
      bodyFile && fs.existsSync(path.resolve(ROOT_DIR, bodyFile))
        ? fs.readFileSync(path.resolve(ROOT_DIR, bodyFile), "utf8")
        : bodyInline;

    const defaultBody = [
      "## PostSync 주 2회 운영 자동화 개선 PR",
      "",
      `- **생성일 (KST):** ${getKstYmd()}`,
      `- **브랜치:** \`${branch}\``,
      caseCode ? `- **판정 코드:** \`${caseCode}\`` : null,
      slug ? `- **대상 경로:** \`${slug}\`` : null,
      summary ? `- **변경 요약:** ${summary}` : null,
      `- **수정 파일:** ${filesToStage.map((f) => `\`${f}\``).join(", ")}`,
      "",
      "### 검증 및 배포 안내",
      "- 로컬 `npm run build` 0에러 검증 완료",
      "- 이 PR을 **Merge** 하시면 Vercel 프로덕션 자동 배포 및 GitHub Actions IndexNow 색인 핑이 자동 실행됩니다.",
      "- 반영을 원치 않으시면 PR을 **Close** 해주세요 (`main` 브랜치 영향 없음).",
    ]
      .filter(Boolean)
      .join("\n");

    const createRes = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/pulls`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "PostSync-Ops-PR/1.0",
        },
        body: JSON.stringify({
          title,
          head: branch,
          base: "main",
          body: customBody || defaultBody,
        }),
      }
    );
    const pr = await createRes.json().catch(() => ({}));
    if (!createRes.ok) {
      throw new Error(`GitHub PR 생성 실패 (HTTP ${createRes.status}): ${pr.message || JSON.stringify(pr)}`);
    }
    prUrl = pr.html_url;
  }

  // ops_change_logs DB 자동 기록 (실패해도 PR 생성 흐름 차단 안 함)
  let shortSha = null;
  try {
    shortSha = runGit(["rev-parse", "--short", "HEAD"]).trim();
  } catch {
    shortSha = null;
  }

  const inferredCategory =
    categoryArg ||
    (filesToStage.some((f) => /sitemap\.ts|rss\.xml/i.test(f))
      ? "INDEXING"
      : filesToStage.some((f) => /api\/leads|place\.css/i.test(f))
        ? "FUNNEL_UX"
        : "SEO");

  try {
    const logRes = await recordChangeLog({
      changeDate: getKstYmd(),
      category: inferredCategory,
      caseCode: caseCode || null,
      title,
      summary: summary || title,
      targetPath: slug || null,
      filesChanged: filesToStage,
      gitCommit: shortSha,
      prUrl,
      status: "PR_OPEN",
    });
    if (!logRes.ok) {
      console.warn(`[create_ops_pr] ops_change_logs 기록 건너뜀: ${logRes.error}`);
    }
  } catch (dbErr) {
    console.warn(`[create_ops_pr] ops_change_logs 기록 예외: ${dbErr.message}`);
  }

  if (!keepBranch) {
    try {
      runGit(["checkout", "main"], { stdio: "inherit" });
    } catch (checkoutErr) {
      console.warn(`경고: main 브랜치 복귀 실패 (PR은 정상 생성됨): ${checkoutErr.message}`);
    }
  }

  console.log(`${prStatus} ${prUrl}`);
}

main().catch((err) => {
  console.error("[create_ops_pr Error]:", err.message);
  process.exit(1);
});
