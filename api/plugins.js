// Vercel Serverless Function — plugin index proxy for whitesalary-plugins-web.
'use strict';

const https = require('https');

const REPO = process.env.GITHUB_REPO || 'VBHC-UHY/whitesalary-plugins';

function httpsGetText(hostname, path, headers = {}, timeoutMs = 9000) {
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                hostname,
                path,
                method: 'GET',
                headers: {
                    'User-Agent': 'WhiteSalary-Plugins-Web/2.0',
                    ...headers,
                },
            },
            (resp) => {
                let body = '';
                resp.setEncoding('utf8');
                resp.on('data', (chunk) => { body += chunk; });
                resp.on('end', () => resolve({ status: resp.statusCode || 0, body }));
            }
        );
        req.setTimeout(timeoutMs, () => req.destroy(new Error('Upstream request timeout')));
        req.on('error', reject);
        req.end();
    });
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'GET') return res.status(405).json({ success: false, error: 'Method not allowed' });

    const token = process.env.GITHUB_TOKEN || '';
    try {
        let text = '';
        if (token) {
            const apiResp = await httpsGetText('api.github.com', `/repos/${REPO}/contents/plugins.json`, {
                Accept: 'application/vnd.github.v3+json',
                Authorization: `token ${token}`,
            });
            if (apiResp.status === 200) {
                const payload = JSON.parse(apiResp.body);
                if (payload && payload.content) {
                    text = Buffer.from(payload.content, 'base64').toString('utf8');
                }
            }
        }
        if (!text) {
            const rawResp = await httpsGetText('raw.githubusercontent.com', `/${REPO}/main/plugins.json`);
            if (rawResp.status !== 200) {
                return res.status(502).json({ success: false, error: `Upstream HTTP ${rawResp.status}`, plugins: [] });
            }
            text = rawResp.body;
        }
        const parsed = JSON.parse(text);
        const plugins = Array.isArray(parsed) ? parsed : (parsed.plugins || []);
        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
        return res.status(200).json({
            success: true,
            schema_version: 2,
            total_count: plugins.length,
            last_updated: parsed.last_updated || '',
            plugins,
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message || '加载失败', plugins: [] });
    }
};
