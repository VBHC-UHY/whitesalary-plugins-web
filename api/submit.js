// Vercel Serverless Function — White Salary Plugin Submission API (PR-first safe mode).
'use strict';

const crypto = require('crypto');
const https = require('https');

const MARKET_SCHEMA_VERSION = 2;
const DEFAULT_REPO = 'VBHC-UHY/whitesalary-plugins';
const DEFAULT_ROLES = ['interceptor', 'tool_provider'];
const DEFAULT_PLATFORMS = ['all'];
const VALID_ROLES = new Set(['interceptor', 'rewriter', 'tool_provider', 'observer']);
const VALID_PERMISSIONS = new Set(['network', 'filesystem', 'database', 'threads', 'extra_imports', 'owner']);
const ROLE_ALIASES = {
    message: 'interceptor',
    reply: 'rewriter',
    tool: 'tool_provider',
    tools: 'tool_provider',
    observe: 'observer',
};
const CATEGORY_ALIASES = {
    '工具': '实用工具',
    '娱乐': '娱乐游戏',
    '社交': '社交互动',
    '天气': '天气日历',
    '翻译': '翻译语言',
    '信息': '新闻资讯',
    'AI': 'AI增强',
    '音乐': '音乐音频',
    '图片': '图片处理',
    '提醒': '提醒待办',
};

const BLOCKED_MODULES = new Set([
    'os', 'sys', 'subprocess', 'importlib', 'multiprocessing',
    'pickle', 'marshal', 'shelve', 'ctypes', 'cffi',
    'signal', 'pty', 'fcntl', 'termios', 'resource',
    'builtins', 'gc', 'inspect', 'types', 'code', 'codeop',
    'runpy', 'webbrowser', 'platform', 'sysconfig',
    'atexit', 'traceback', 'linecache',
]);
const PERMISSION_MODULES = {
    network: new Set(['aiohttp', 'httpx', 'requests', 'urllib', 'http', 'socket', 'ftplib', 'smtplib']),
    filesystem: new Set(['pathlib', 'io', 'tempfile', 'glob', 'shutil', 'csv', 'zipfile', 'tarfile']),
    database: new Set(['sqlite3']),
    threads: new Set(['threading', 'concurrent']),
};
const ALLOWED_MODULES = new Set([
    'json', 'datetime', 'time', 'random', 're', 'math',
    'hashlib', 'base64', 'collections', 'dataclasses',
    'enum', 'typing', 'asyncio', 'logging', 'string',
    'itertools', 'functools', 'decimal', 'fractions',
    'statistics', 'uuid', 'textwrap', 'unicodedata',
    'white_salary.core.plugins.base',
]);

const MAX_CODE_CHARS = 120000;
const MAX_ASSETS = 8;
const MAX_ASSET_BYTES = 250000;

function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function asList(value) {
    if (value === undefined || value === null || value === '') return [];
    if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
    if (typeof value === 'string') {
        return value.replace(/，/g, ',').split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
    }
    return [String(value).trim()].filter(Boolean);
}

function normalizeCategory(value) {
    const raw = String(value || '').trim();
    if (!raw) return '实用工具';
    return CATEGORY_ALIASES[raw] || raw;
}

function normalizeStringList(value, options = {}) {
    const {
        defaultValue = [],
        aliases = {},
        allowed = null,
        field = 'field',
    } = options;
    const rawItems = asList(value);
    if (!rawItems.length) return [...defaultValue];

    const result = [];
    const invalid = [];
    for (const raw of rawItems) {
        let item = String(raw).trim().toLowerCase();
        if (!item) continue;
        item = aliases[item] || item;
        if (allowed && !allowed.has(item)) {
            invalid.push(item);
            continue;
        }
        if (!result.includes(item)) result.push(item);
    }
    if (invalid.length) {
        throw new Error(`${field} 包含不支持的值: ${invalid.join(', ')}`);
    }
    return result.length ? result : [...defaultValue];
}

function normalizeAssetPaths(value) {
    const result = [];
    for (const raw of asList(value)) {
        const relPath = String(raw).trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (!relPath) continue;
        const parts = relPath.split('/').filter(Boolean);
        if (
            !parts.length ||
            parts.includes('..') ||
            parts.includes('.') ||
            parts.some((p) => p === '.git' || p.startsWith('.')) ||
            /^[a-zA-Z]:/.test(relPath)
        ) {
            throw new Error(`不安全的资源路径: ${raw}`);
        }
        if (['plugin.py', 'config.json', '__init__.py'].includes(relPath)) continue;
        if (!result.includes(relPath)) result.push(relPath);
    }
    return result;
}

function normalizeDependencies(value) {
    if (value === undefined || value === null || value === '') return {};
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    const python = asList(value);
    return python.length ? { python } : {};
}

function normalizeUploadedFiles(files) {
    if (!Array.isArray(files)) return [];
    if (files.length > MAX_ASSETS) {
        throw new Error(`附加资源文件最多允许 ${MAX_ASSETS} 个`);
    }
    return files.map((file) => {
        if (!file || !file.path || file.content === undefined) {
            throw new Error('每个附加文件必须包含 path 与 content');
        }
        const [safePath] = normalizeAssetPaths([file.path]);
        if (!safePath) {
            throw new Error(`无效的附加文件路径: ${file.path}`);
        }
        const content = String(file.content);
        const encoding = file.encoding === 'base64' ? 'base64' : 'utf-8';
        const byteLen = Buffer.byteLength(content, encoding === 'base64' ? 'base64' : 'utf8');
        if (byteLen > MAX_ASSET_BYTES) {
            throw new Error(`附加文件 ${safePath} 超过大小限制 (${Math.round(MAX_ASSET_BYTES / 1024)}KB)`);
        }
        return { path: safePath, content, encoding };
    });
}

function stripPythonComments(code) {
    return code
        .split(/\r?\n/)
        .map((line) => {
            const idx = line.indexOf('#');
            if (idx === -1) return line;
            // Naive quote awareness: only strip # outside quotes
            let inSingle = false;
            let inDouble = false;
            for (let i = 0; i < line.length; i++) {
                const ch = line[i];
                if (ch === '\\') { i++; continue; }
                if (ch === "'" && !inDouble) inSingle = !inSingle;
                else if (ch === '"' && !inSingle) inDouble = !inDouble;
                else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
            }
            return line;
        })
        .join('\n');
}

function screenPluginCode(code, permissions) {
    const issues = [];
    const permSet = new Set((permissions || []).map((p) => String(p).toLowerCase()));

    if (!code || !code.trim()) {
        return ['插件代码不能为空'];
    }
    if (code.length > MAX_CODE_CHARS) {
        return [`插件代码长度超出上限（最大 ${MAX_CODE_CHARS} 字符）`];
    }

    const stripped = stripPythonComments(code);

    // 1. Must subclass Plugin
    if (!/\bclass\s+[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\bPlugin\b[^)]*\)\s*:/.test(stripped)) {
        issues.push('plugin.py 必须定义继承自 white_salary.core.plugins.base.Plugin 的插件类');
    }

    // 2. Check imports
    const importLines = stripped.split('\n');
    for (const rawLine of importLines) {
        const line = rawLine.trim();
        let mods = [];
        const mFrom = /^from\s+([a-zA-Z0-9_.]+)\s+import\b/.exec(line);
        const mImp = /^import\s+(.+)$/.exec(line);
        if (mFrom) {
            mods = [mFrom[1]];
        } else if (mImp) {
            mods = mImp[1]
                .split(',')
                .map((part) => part.trim().split(/\s+as\s+/i)[0].trim())
                .filter(Boolean);
        }

        for (const mod of mods) {
            if (mod.startsWith('.')) continue;
            const root = mod.split('.')[0];
            if (mod.startsWith('white_salary.') && mod !== 'white_salary.core.plugins.base') {
                issues.push(`禁止导入内部模块: ${mod}`);
                continue;
            }
            if (BLOCKED_MODULES.has(root)) {
                issues.push(`禁止导入危险模块: ${mod}`);
                continue;
            }
            let matchedPerm = null;
            for (const [perm, set] of Object.entries(PERMISSION_MODULES)) {
                if (set.has(root)) {
                    matchedPerm = perm;
                    break;
                }
            }
            if (matchedPerm) {
                if (!permSet.has(matchedPerm)) {
                    issues.push(`导入 ${mod} 需要在权限列表中勾选声明: ${matchedPerm}`);
                }
                continue;
            }
            if (!ALLOWED_MODULES.has(mod) && !ALLOWED_MODULES.has(root) && !permSet.has('extra_imports')) {
                issues.push(`导入第三方模块 ${mod} 需要勾选声明权限: extra_imports`);
            }
        }
    }

    // 3. Always-blocked dynamic execution calls
    const blockedCallRe = /\b(eval|exec|compile|__import__|getattr|setattr|delattr|globals|locals|vars|breakpoint)\s*\(/g;
    let match;
    while ((match = blockedCallRe.exec(stripped)) !== null) {
        issues.push(`禁止的动态执行/自省调用: ${match[1]}()`);
    }

    // 4. Dangerous attributes
    const blockedAttrRe = /(\.__class__|__globals__|__builtins__|__subclasses__|__bases__|__mro__|__getattribute__|__reduce__|__reduce_ex__|\.(?:system|popen|fork|execv|execve|spawnv)\s*\()/g;
    while ((match = blockedAttrRe.exec(stripped)) !== null) {
        issues.push(`禁止访问高危属性或系统调用: ${match[1]}`);
    }

    // 5. Filesystem calls without filesystem permission
    if (!permSet.has('filesystem')) {
        const fsCallRe = /(?<![.\w])open\s*\(|\.(?:write_text|write_bytes|unlink|rmdir|rename|mkdir|rmtree)\s*\(/g;
        while ((match = fsCallRe.exec(stripped)) !== null) {
            issues.push(`检测到本地文件操作 ${match[0].trim()}，需要勾选声明权限: filesystem`);
        }
    }

    // 6. Windows cp1252 strftime non-ASCII trap
    const strftimeRe = /\.strftime\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
    while ((match = strftimeRe.exec(stripped)) !== null) {
        if (/[^\x00-\x7F]/.test(match[2])) {
            issues.push('strftime() 格式串不能包含中文等非 ASCII 字符（Windows 环境会报错），请改用 f-string 拼接年月日');
        }
    }

    return Array.from(new Set(issues));
}

function buildConfig(data) {
    const pluginId = data.id;
    return {
        schema_version: MARKET_SCHEMA_VERSION,
        id: pluginId,
        name: data.name || pluginId,
        cn_name: String(data.cn_name).trim(),
        version: String(data.version || '1.0.0').trim(),
        author: String(data.author).trim(),
        description: String(data.description).trim(),
        full_description: String(data.full_description || data.description).trim(),
        category: normalizeCategory(data.category),
        keywords: asList(data.keywords),
        triggers: asList(data.triggers || data.commands),
        features: asList(data.features),
        usage: String(data.usage || '').trim(),
        commands: asList(data.commands || data.triggers),
        changelog: String(data.changelog || `v${data.version || '1.0.0'} - 初始版本`).trim(),
        notes: String(data.notes || '').trim(),
        roles: normalizeStringList(data.roles, {
            defaultValue: DEFAULT_ROLES,
            aliases: ROLE_ALIASES,
            allowed: VALID_ROLES,
            field: 'roles',
        }),
        platforms: normalizeStringList(data.platforms, {
            defaultValue: DEFAULT_PLATFORMS,
            field: 'platforms',
        }),
        permissions: normalizeStringList(data.permissions, {
            defaultValue: [],
            allowed: VALID_PERMISSIONS,
            field: 'permissions',
        }),
        requires_service: normalizeStringList(data.requires_service || data.requires_services),
        dependencies: normalizeDependencies(data.dependencies),
        assets: normalizeAssetPaths(data.assets),
        featured: false,
    };
}

function buildIndexEntry(config, repo, oldEntry = {}) {
    return {
        schema_version: MARKET_SCHEMA_VERSION,
        id: config.id,
        name: config.name || config.id,
        cn_name: config.cn_name || config.name || config.id,
        version: config.version || '1.0.0',
        author: config.author || '',
        description: config.description || '',
        full_description: config.full_description || config.description || '',
        category: config.category || '实用工具',
        keywords: config.keywords || [],
        triggers: config.triggers || [],
        features: config.features || [],
        usage: config.usage || '',
        commands: config.commands || config.triggers || [],
        changelog: config.changelog || '',
        notes: config.notes || '',
        roles: config.roles || DEFAULT_ROLES,
        platforms: config.platforms || DEFAULT_PLATFORMS,
        permissions: config.permissions || [],
        requires_service: config.requires_service || [],
        dependencies: config.dependencies || {},
        assets: config.assets || [],
        downloads: Number(oldEntry.downloads || 0),
        rating: Number(oldEntry.rating || 5.0),
        featured: Boolean(oldEntry.featured || false),
        download_url: `https://raw.githubusercontent.com/${repo}/main/plugins/${config.id}`,
    };
}

function githubRequest(method, path, token, bodyObj = null, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
        const bodyStr = bodyObj !== null ? JSON.stringify(bodyObj) : null;
        const headers = {
            Accept: 'application/vnd.github.v3+json',
            'User-Agent': 'WhiteSalary-Plugins-Web/2.0',
            ...(token ? { Authorization: `token ${token}` } : {}),
            ...(bodyStr !== null
                ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) }
                : {}),
        };
        const req = https.request(
            { hostname: 'api.github.com', path, method, headers },
            (resp) => {
                let text = '';
                resp.setEncoding('utf8');
                resp.on('data', (chunk) => { text += chunk; });
                resp.on('end', () => {
                    let json = null;
                    try { json = text ? JSON.parse(text) : null; } catch (_) {}
                    resolve({ status: resp.statusCode || 0, text, json });
                });
            }
        );
        req.setTimeout(timeoutMs, () => req.destroy(new Error('GitHub API request timeout')));
        req.on('error', reject);
        if (bodyStr !== null) req.write(bodyStr);
        req.end();
    });
}

async function readGithubJson(repo, path, token, branch = 'main') {
    const resp = await githubRequest('GET', `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, token);
    if (resp.status !== 200 || !resp.json || !resp.json.content) return { value: null, sha: null };
    const value = JSON.parse(Buffer.from(resp.json.content, 'base64').toString('utf8'));
    return { value, sha: resp.json.sha };
}

async function readGithubSha(repo, path, token, branch) {
    const resp = await githubRequest('GET', `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`, token);
    if (resp.status !== 200 || !resp.json) return null;
    return resp.json.sha || null;
}

function encodeContent(content, encoding = 'utf-8') {
    if (encoding === 'base64') return String(content);
    return Buffer.from(content, 'utf8').toString('base64');
}

async function putGithubFile(repo, path, content, message, token, branch, encoding = 'utf-8') {
    const sha = await readGithubSha(repo, path, token, branch);
    const body = {
        message,
        content: encodeContent(content, encoding),
        branch,
    };
    if (sha) body.sha = sha;
    const resp = await githubRequest('PUT', `/repos/${repo}/contents/${path}`, token, body);
    if (resp.status < 200 || resp.status >= 300) {
        const msg = (resp.json && resp.json.message) || resp.text || `HTTP ${resp.status}`;
        throw new Error(`写入 ${path} 失败: ${msg}`);
    }
    return resp.json;
}

function verifyAdminKey(provided) {
    const expected = process.env.MARKET_ADMIN_KEY || process.env.ADMIN_PASSWORD || '';
    if (!expected || !provided) return false;
    const a = Buffer.from(String(expected), 'utf8');
    const b = Buffer.from(String(provided), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function parseBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'object') return req.body;
    try { return JSON.parse(String(req.body)); } catch (_) { return {}; }
}

const handler = async (req, res) => {
    setCors(res);

    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: '仅支持 POST 请求' });
    }

    try {
        const data = parseBody(req);
        const requiredFields = [
            ['id', '插件 ID'],
            ['cn_name', '插件中文名称'],
            ['author', '作者名'],
            ['description', '一句话简介'],
            ['code', 'plugin.py 代码'],
        ];
        for (const [key, label] of requiredFields) {
            if (!data[key] || !String(data[key]).trim()) {
                return res.status(400).json({ success: false, error: `缺少必填字段：${label} (${key})` });
            }
        }

        const pluginId = String(data.id).trim();
        if (!/^[a-z][a-z0-9_]{1,63}$/.test(pluginId)) {
            return res.status(400).json({
                success: false,
                error: '插件 ID 必须以小写字母开头，仅含小写字母、数字和下划线（长度 2-64）',
            });
        }
        data.id = pluginId;

        const config = buildConfig(data);
        const uploadedFiles = normalizeUploadedFiles(data.files);
        for (const file of uploadedFiles) {
            if (!config.assets.includes(file.path)) config.assets.push(file.path);
        }

        // Static security & schema screening BEFORE touching GitHub
        const codeIssues = screenPluginCode(String(data.code), config.permissions);
        if (codeIssues.length) {
            return res.status(400).json({
                success: false,
                error: '插件代码未通过静态安全与规范筛查，请修正后重新提交',
                issues: codeIssues,
            });
        }

        // Optional direct publish check BEFORE touching GitHub
        const wantDirect = Boolean(data.direct_publish);
        if (wantDirect && !verifyAdminKey(data.admin_key)) {
            return res.status(403).json({
                success: false,
                error: '管理员直发密钥无效或服务端未配置 MARKET_ADMIN_KEY，请改用默认 Pull Request 通道提交',
            });
        }

        const token = process.env.GITHUB_TOKEN || '';
        const repo = process.env.GITHUB_REPO || DEFAULT_REPO;
        if (!token) {
            return res.status(500).json({
                success: false,
                error: '服务端未配置 GITHUB_TOKEN，暂时无法写入插件仓库',
            });
        }

        const { value: currentIndex, sha: indexSha } = await readGithubJson(repo, 'plugins.json', token, 'main');
        const pluginsData = Array.isArray(currentIndex)
            ? { version: '2.0.0', plugins: currentIndex }
            : (currentIndex || { version: '2.0.0', plugins: [] });
        if (!Array.isArray(pluginsData.plugins)) pluginsData.plugins = [];

        const oldEntry = pluginsData.plugins.find((p) => p && p.id === pluginId) || null;
        if (oldEntry && !data.allow_update) {
            return res.status(400).json({
                success: false,
                error: `插件 ID「${pluginId}」已存在；如要提交更新版本，请勾选「允许更新已有插件」。`,
            });
        }

        const actionVerb = oldEntry ? '更新' : '新增';
        const configText = JSON.stringify(config, null, 2) + '\n';

        // Mode A: Maintainer direct publish to main (verified by timingSafeEqual above)
        if (wantDirect) {
            await putGithubFile(repo, `plugins/${pluginId}/plugin.py`, String(data.code), `${actionVerb}插件: ${config.cn_name} (${pluginId})`, token, 'main');
            await putGithubFile(repo, `plugins/${pluginId}/config.json`, configText, `${actionVerb}插件配置: ${config.cn_name} (${pluginId})`, token, 'main');
            for (const file of uploadedFiles) {
                await putGithubFile(repo, `plugins/${pluginId}/${file.path}`, file.content, `${actionVerb}插件资源: ${pluginId}/${file.path}`, token, 'main', file.encoding);
            }

            pluginsData.version = '2.0.0';
            pluginsData.schema_version = MARKET_SCHEMA_VERSION;
            pluginsData.last_updated = new Date().toISOString().slice(0, 10);
            pluginsData.plugins = pluginsData.plugins
                .filter((p) => p && p.id !== pluginId)
                .concat(buildIndexEntry(config, repo, oldEntry || {}))
                .sort((a, b) => String(a.cn_name || a.id).localeCompare(String(b.cn_name || b.id), 'zh-CN'));
            pluginsData.total_count = pluginsData.plugins.length;

            const idxBody = {
                message: `${actionVerb}插件索引: ${config.cn_name} (${pluginId})`,
                content: Buffer.from(JSON.stringify(pluginsData, null, 2) + '\n', 'utf8').toString('base64'),
                branch: 'main',
            };
            if (indexSha) idxBody.sha = indexSha;
            const idxResp = await githubRequest('PUT', `/repos/${repo}/contents/plugins.json`, token, idxBody);
            if (idxResp.status < 200 || idxResp.status >= 300) {
                throw new Error(`更新 plugins.json 失败: HTTP ${idxResp.status}`);
            }

            return res.status(200).json({
                success: true,
                mode: 'direct',
                message: `插件「${config.cn_name}」已直接发布到主分支`,
                plugin_id: pluginId,
                schema_version: MARKET_SCHEMA_VERSION,
                assets: config.assets,
                repo_url: `https://github.com/${repo}/tree/main/plugins/${pluginId}`,
            });
        }

        // Mode B (Default): Safe Pull Request flow — never writes unreviewed code straight to main
        const refResp = await githubRequest('GET', `/repos/${repo}/git/ref/heads/main`, token);
        if (refResp.status !== 200 || !refResp.json || !refResp.json.object || !refResp.json.object.sha) {
            throw new Error(`无法读取主分支 HEAD（HTTP ${refResp.status}）`);
        }
        const baseSha = refResp.json.object.sha;
        const branchName = `submit/${pluginId}-${Date.now().toString(36)}`;

        const createBranchResp = await githubRequest('POST', `/repos/${repo}/git/refs`, token, {
            ref: `refs/heads/${branchName}`,
            sha: baseSha,
        });
        if (createBranchResp.status < 200 || createBranchResp.status >= 300) {
            throw new Error(`创建提交分支失败（HTTP ${createBranchResp.status}）`);
        }

        await putGithubFile(repo, `plugins/${pluginId}/plugin.py`, String(data.code), `${actionVerb}插件: ${config.cn_name} (${pluginId})`, token, branchName);
        await putGithubFile(repo, `plugins/${pluginId}/config.json`, configText, `${actionVerb}插件配置: ${config.cn_name} (${pluginId})`, token, branchName);
        for (const file of uploadedFiles) {
            await putGithubFile(repo, `plugins/${pluginId}/${file.path}`, file.content, `${actionVerb}插件资源: ${pluginId}/${file.path}`, token, branchName, file.encoding);
        }

        const prTitle = `[插件提交] ${actionVerb} ${config.cn_name} (${pluginId} v${config.version})`;
        const prBody = [
            `### 插件信息`,
            `- **插件 ID**: \`${pluginId}\``,
            `- **名称**: ${config.cn_name} (v${config.version})`,
            `- **作者**: ${config.author}`,
            `- **分类**: ${config.category}`,
            `- **运行角色**: ${config.roles.join(', ')}`,
            `- **声明权限**: ${config.permissions.length ? config.permissions.join(', ') : '无（纯本地零权限）'}`,
            `- **简介**: ${config.description}`,
            '',
            `### 提交前静态筛查`,
            `- [x] 已通过提交站服务端静态安全与 Plugin 基类检查`,
            `- [ ] 等待 GitHub Actions \`validate_plugins.py\` 复核`,
            `- [ ] 等待维护者人工审阅源码并合并（合并后将自动重建 \`plugins.json\` 与 \`README.md\`）`,
        ].join('\n');

        const prResp = await githubRequest('POST', `/repos/${repo}/pulls`, token, {
            title: prTitle,
            head: branchName,
            base: 'main',
            body: prBody,
        });
        if (prResp.status < 200 || prResp.status >= 300 || !prResp.json) {
            const msg = (prResp.json && prResp.json.message) || prResp.text || `HTTP ${prResp.status}`;
            throw new Error(`创建 Pull Request 失败: ${msg}`);
        }

        return res.status(200).json({
            success: true,
            mode: 'pr',
            message: `已为「${config.cn_name}」创建审核 PR #${prResp.json.number}，待 CI 通过并合并后将自动上线！`,
            plugin_id: pluginId,
            branch: branchName,
            pr_number: prResp.json.number,
            pr_url: prResp.json.html_url,
            schema_version: MARKET_SCHEMA_VERSION,
            assets: config.assets,
        });
    } catch (error) {
        const isValidation = /包含不支持的值|不安全的资源路径|附加文件|缺少/.test(error.message || '');
        return res.status(isValidation ? 400 : 500).json({
            success: false,
            error: error.message || '提交失败',
        });
    }
};

handler._internals = {
    screenPluginCode,
    buildConfig,
    normalizeAssetPaths,
    normalizeCategory,
    verifyAdminKey,
};

module.exports = handler;
