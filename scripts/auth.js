"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
Object.defineProperty(exports, "__esModule", { value: true });
var node_http_1 = require("node:http");
var db_ts_1 = require("../src/db.ts");
var clientId = process.env.GOOGLE_CLIENT_ID;
var clientSecret = process.env.GOOGLE_CLIENT_SECRET;
var port = 3000;
var redirectUri = "http://127.0.0.1:".concat(port, "/oauth2callback");
if (!clientId || !clientSecret) {
    console.error('\x1b[31mError: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in your .env file.\x1b[0m');
    console.error('See .env.example for guidance.');
    process.exit(1);
}
// Initialize SQLite database
(0, db_ts_1.initDb)();
var authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.searchParams.set('client_id', clientId);
authUrl.searchParams.set('redirect_uri', redirectUri);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.readonly');
authUrl.searchParams.set('access_type', 'offline');
authUrl.searchParams.set('prompt', 'consent');
var server = node_http_1.default.createServer(function (req, res) { return __awaiter(void 0, void 0, void 0, function () {
    var reqUrl, code, error, tokenResponse, errorText, data, err_1;
    return __generator(this, function (_a) {
        switch (_a.label) {
            case 0:
                reqUrl = new URL(req.url || '/', "http://".concat(req.headers.host));
                if (!(reqUrl.pathname === '/oauth2callback')) return [3 /*break*/, 8];
                code = reqUrl.searchParams.get('code');
                error = reqUrl.searchParams.get('error');
                if (error) {
                    res.writeHead(400, { 'Content-Type': 'text/html' });
                    res.end("<h1>Authentication Failed</h1><p>".concat(error, "</p>"));
                    console.error('\x1b[31mAuthentication failed:\x1b[0m', error);
                    server.close();
                    process.exit(1);
                }
                if (!code) {
                    res.writeHead(400, { 'Content-Type': 'text/html' });
                    res.end('<h1>Missing code parameter</h1>');
                    return [2 /*return*/];
                }
                _a.label = 1;
            case 1:
                _a.trys.push([1, 6, , 7]);
                console.log('Exchanging authorization code for tokens...');
                return [4 /*yield*/, fetch('https://oauth2.googleapis.com/token', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                        body: new URLSearchParams({
                            code: code,
                            client_id: clientId,
                            client_secret: clientSecret,
                            redirect_uri: redirectUri,
                            grant_type: 'authorization_code',
                        }).toString(),
                    })];
            case 2:
                tokenResponse = _a.sent();
                if (!!tokenResponse.ok) return [3 /*break*/, 4];
                return [4 /*yield*/, tokenResponse.text()];
            case 3:
                errorText = _a.sent();
                throw new Error("Token exchange failed (".concat(tokenResponse.status, "): ").concat(errorText));
            case 4: return [4 /*yield*/, tokenResponse.json()];
            case 5:
                data = (_a.sent());
                if (!data.refresh_token) {
                    console.warn('\x1b[33mWarning: Google did not return a refresh_token. If you already authorized this app, revoke access in your Google Account security settings and re-run with prompt=consent.\x1b[0m');
                }
                (0, db_ts_1.saveTokens)({
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token || '',
                    expiresAtMs: Date.now() + data.expires_in * 1000,
                });
                res.writeHead(200, { 'Content-Type': 'text/html' });
                res.end("\n        <div style=\"font-family: sans-serif; text-align: center; margin-top: 50px;\">\n          <h1 style=\"color: #2e7d32;\">Authentication Successful!</h1>\n          <p>OAuth tokens have been securely encrypted and stored in <code>tracker.sqlite</code>.</p>\n          <p>You can close this tab and return to your terminal.</p>\n        </div>\n      ");
                console.log('\x1b[32mSuccess! Tokens securely saved to tracker.sqlite.\x1b[0m');
                console.log('You can now run: npm run fetch');
                server.close();
                process.exit(0);
                return [3 /*break*/, 7];
            case 6:
                err_1 = _a.sent();
                res.writeHead(500, { 'Content-Type': 'text/html' });
                res.end("<h1>Token Exchange Error</h1><p>".concat(err_1 instanceof Error ? err_1.message : String(err_1), "</p>"));
                console.error('\x1b[31mError during token exchange:\x1b[0m', err_1);
                server.close();
                process.exit(1);
                return [3 /*break*/, 7];
            case 7: return [3 /*break*/, 9];
            case 8:
                res.writeHead(404);
                res.end('Not Found');
                _a.label = 9;
            case 9: return [2 /*return*/];
        }
    });
}); });
server.listen(port, '127.0.0.1', function () {
    console.log('\n========================================');
    console.log('Google OAuth2 Local Authorization Flow');
    console.log('========================================');
    console.log('\nPlease open this URL in your browser to authorize Gmail access:\n');
    console.log("\u001B[36m".concat(authUrl.toString(), "\u001B[0m\n"));
    console.log('Waiting for authorization callback on http://127.0.0.1:3000/oauth2callback ...\n');
});
