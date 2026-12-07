// Vercel Serverless Function — White Salary Plugin Market Developer Center & Submission Queue API.
//
// Security design:
// - NEVER stores or reads password hashes / session tokens in the public GitHub repository.
// - GET  /api/developer?action=list         -> public developer directory (sanitized)
// - GET  /api/developer?action=submissions  -> recent plugin submission Pull Requests
// - POST /api/developer { action: "apply" } -> creates a public GitHub Issue for directory application
'use strict';

const https = require('https');

const REPO = process.env.GITHUB_REPO || 'VBHC-UHY/whitesalary-plugins';
const USERNAME_RE = /^[a-zA-Z0-9_\u4e00-\u9fa5-]{2,24}$/;
const GITHUB_HANDLE_RE = /^[a-zA-Z0-9-]{0,39}$/;

function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function httpsRequest(hostname, method, path, headers = {}, bodyObj = null, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const bodyStr = bodyObj !== null ? JSON.stringify(bodyObj) : null;
        const finalHeaders = {
            'User-Agent': 'WhiteSalary-Plugins-Web/2.0',
            ...headers,
            ...(bodyStr !== null
                ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) }
                : {}),
        };
        const req = https.request({ hostname, path, method, headers: finalHeaders }, (resp) => {
            let text = '';
            resp.setEncoding('utf8');
            resp.on('data', (chunk) => { text += chunk; });
            resp.on('end', () => {
                let json = null;
                try { json = text ? JSON.parse(text) : null; } catch (_) {}
                resolve({ status: resp.statusCode || 0, text, json });
            });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('Upstream request timeout')));
        req.on('error', reject);
        if (bodyStr !== null) req.write(bodyStr);
        req.end();
    });
}

function parseBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'object') return req.body;
    try { return JSON.parse(String(req.body)); } catch (_) { return {}; }
}

async function fetchPublicDevelopers(token) {
    let rawData = null;
    if (token) {
        const resp = await httpsRequest('api.github.com', 'GET', `/repos/${REPO}/contents/developers.json`, {
            Accept: 'application/vnd.github.v3+json',
            Authorization: `token ${token}`,
        });
        if (resp.status === 200 && resp.json && resp.json.content) {
            rawData = JSON.parse(Buffer.from(resp.json.content, 'base64').toString('utf8'));
        }
    }
    if (!rawData) {
        const rawResp = await httpsRequest('raw.githubusercontent.com', 'GET', `/${REPO}/main/developers.json`);
        if (rawResp.status === 200 && rawResp.json) {
            rawData = rawResp.json;
        }
    }
    const devsMap = (rawData && rawData.developers && typeof rawData.developers === 'object')
        ? rawData.developers
        : {};

    // Strictly whitelist public profile fields — NEVER expose password_hash/password/tokens
    return Object.entries(devsMap).map(([key, info]) => {
        const d = (info && typeof info === 'object') ? info : {};
        const submitted = Array.isArray(d.plugins_submitted) ? d.plugins_submitted : [];
        return {
            username: String(d.username || key),
            role: String(d.role || 'developer'),
            status: String(d.status || 'approved'),
            created_at: String(d.created_at || ''),
            github: String(d.github || ''),
            bio: String(d.bio || ''),
            plugins_count: submitted.length,
            plugins_submitted: submitted.map((p) => String(p)),
        };
    });
}

async function fetchSubmissions(token) {
    const headers = {
        Accept: 'application/vnd.github.v3+json',
        ...(token ? { Authorization: `token ${token}` } : {}),
    };
    const resp = await httpsRequest(
        'api.github.com',
        'GET',
        `/repos/${REPO}/pulls?state=all&sort=updated&direction=desc&per_page=20`,
        headers
    );
    if (resp.status !== 200 || !Array.isArray(resp.json)) {
        const msg = (resp.json && resp.json.message) || `GitHub HTTP ${resp.status}`;
        throw new Error(`无法读取审核队列: ${msg}`);
    }
    return resp.json.map((pr) => ({
        number: pr.number,
        title: String(pr.title || ''),
        state: pr.merged_at ? 'merged' : String(pr.state || 'open'),
        merged_at: pr.merged_at || null,
        created_at: pr.created_at || '',
        updated_at: pr.updated_at || '',
        author: (pr.user && pr.user.login) || 'unknown',
        head_ref: (pr.head && pr.head.ref) || '',
        html_url: pr.html_url || '',
        labels: Array.isArray(pr.labels) ? pr.labels.map((l) => String(l.name || '')).filter(Boolean) : [],
    }));
}

module.exports = async (req, res) => {
    setCors(res);

    if (req.method === 'OPTIONS') return res.status(204).end();

    const body = parseBody(req);
    const action = String((req.query && req.query.action) || body.action || 'list').trim().toLowerCase();
    const token = process.env.GITHUB_TOKEN || '';

    try {
        if (action === 'list') {
            const developers = await fetchPublicDevelopers(token);
            res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
            return res.status(200).json({
                success: true,
                repo: REPO,
                total_count: developers.length,
                developers,
            });
        }

        if (action === 'submissions') {
            const submissions = await fetchSubmissions(token);
            res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
            return res.status(200).json({
                success: true,
                repo: REPO,
                total_count: submissions.length,
                submissions,
            });
        }

        if (action === 'apply') {
            if (req.method !== 'POST') {
                return res.status(405).json({ success: false, error: '申请操作仅支持 POST 请求' });
            }
            const username = String(body.username || '').trim();
            const github = String(body.github || '').trim().replace(/^@/, '');
            const bio = String(body.bio || '').trim().slice(0, 500);

            if (!USERNAME_RE.test(username)) {
                return res.status(400).json({
                    success: false,
                    error: '开发者昵称需为 2-24 位中文、字母、数字、下划线或短横线',
                });
            }
            if (github && !GITHUB_HANDLE_RE.test(github)) {
                return res.status(400).json({
                    success: false,
                    error: 'GitHub 用户名格式不正确（仅允许字母、数字与短横线）',
                });
            }
            if (!token) {
                return res.status(500).json({
                    success: false,
                    error: '服务端未配置 GITHUB_TOKEN，暂无法自动提交申请，请直接前往 GitHub 仓库提 Issue',
                });
            }

            const issueBody = [
                '### 社区开发者名录申请',
                `- **申请昵称**: ${username}`,
                `- **GitHub 账号**: ${github ? `@${github}` : '未填写'}`,
                `- **个人简介 / 计划开发的插件**:`,
                '',
                bio || '（未填写）',
                '',
                '---',
                '> 本申请由插件市场在线提交站自动创建，不含任何密码或私密凭据。',
            ].join('\n');

            const resp = await httpsRequest(
                'api.github.com',
                'POST',
                `/repos/${REPO}/issues`,
                {
                    Accept: 'application/vnd.github.v3+json',
                    Authorization: `token ${token}`,
                },
                {
                    title: `[开发者名录申请] ${username}`,
                    body: issueBody,
                }
            );
            if (resp.status < 200 || resp.status >= 300 || !resp.json) {
                const msg = (resp.json && resp.json.message) || `GitHub HTTP ${resp.status}`;
                throw new Error(`提交申请失败: ${msg}`);
            }

            return res.status(200).json({
                success: true,
                message: `已提交开发者名录申请（Issue #${resp.json.number}），维护者确认后将加入公开名录。`,
                issue_number: resp.json.number,
                issue_url: resp.json.html_url,
            });
        }

        if (action === 'register' || action === 'login' || action === 'verify') {
            return res.status(410).json({
                success: false,
                error: '已停用基于公开仓库的密码登录机制，请使用 PR 提交通道或「申请加入开发者名录」功能。',
            });
        }

        return res.status(400).json({ success: false, error: `未知操作: ${action}` });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || '服务内部错误' });
    }
};
