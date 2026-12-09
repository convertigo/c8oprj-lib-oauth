/*
 * lib_OAuth - authorization code flow of the OpenID sign-in (sequence loginOpenIDWithCode)
 *
 * The provider sends the user back to the callback page getToken.html with an authorization code, which the page gives
 * to the application. loginOpenIDWithCode exchanges that code at the token endpoint of the provider (RFC 6749 4.1.3):
 * - with the client credentials of lib_oauth.openid.clientid and lib_oauth.openid.clientsecret.secret, sent in an HTTP
 *   Basic Authorization header (client_secret_basic), the client id also in the body;
 * - at the token_endpoint of the discovery document of the provider (libOAuthJwt.openIdProviderConfiguration: the issuer
 *   lib_oauth.openid.issuer, or the issuer of the authorization endpoint lib_oauth.openid.endpoint);
 * - with the redirect URI computed on the server, never taken from the request: the getToken.html page of the base of
 *   the symbol lib_oauth.callback.base_url, as the GetOAuthCallbacks sequence of lib_UserManager_ui_ngx gives it to the
 *   sign-in page (https://c8ocloud.convertigo.net/convertigo by default).
 * The tokens of the answer (access_token, id_token) go back to the sequence, which verifies them as
 * loginOpenIDWithAccessToken does; they are never logged.
 *
 * Needs js/jwt_verify.js (include it first). Written in ES5 for the Convertigo Rhino engine; the Java dependent parts
 * are isolated in javaPlatform() so the logic can be unit tested under Node.
 */
var libOAuthOpenIdCode = (function () {
	var DEFAULT_CALLBACK_BASE = "https://c8ocloud.convertigo.net/convertigo";
	var CALLBACK_PAGE = "/projects/lib_OAuth/getToken.html";
	// The base URL rule of lib_UserManager_ui_ngx js/oauth_callback_url.js (GetOAuthCallbacks): scheme, host, optional
	// port and path, no credentials, query, fragment, space or percent sign.
	var CALLBACK_BASE = /^https?:\/\/(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?(?:\/[A-Za-z0-9._~+\/-]*)?$/;
	// RFC 6749 VSCHAR: an authorization code is printable ASCII
	var CODE = /^[\x20-\x7E]+$/;
	var MAX_CODE_LENGTH = 4096;
	var MAX_RESPONSE_LENGTH = 1048576;

	function CodeError(message) {
		this.message = message;
	}

	function fail(message) {
		throw new CodeError(message);
	}

	function isString(value) {
		return typeof value === "string" || value instanceof String;
	}

	function trim(value) {
		return String(value).replace(/^\s+|\s+$/g, "");
	}

	function javaPlatform() {
		return {
			symbol: function (name) {
				var symbols = com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
				var value = symbols.symbolsGetValue(name);
				if (value == null) {
					return "";
				}
				try {
					// Compiled as a ${name} reference, like the former bean properties: a %ENV% value is resolved.
					value = symbols.getCompiledValue("${" + name + "}");
				} catch (e) {
					// keep the raw value when it refers to an undefined symbol
				}
				return trim(value);
			},
			basic: function (user, password) {
				return "Basic " + String(java.util.Base64.getEncoder().encodeToString(new java.lang.String(user + ":" + password).getBytes("UTF-8")));
			},
			// POST of a form (ProxySelector and Authenticator are installed by the engine ProxyManager): { status, text }.
			postForm: function (url, body, authorization) {
				var connection = new java.net.URL(url).openConnection();
				connection.setConnectTimeout(5000);
				connection.setReadTimeout(10000);
				connection.setInstanceFollowRedirects(false);
				connection.setUseCaches(false);
				connection.setRequestMethod("POST");
				connection.setDoOutput(true);
				connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
				connection.setRequestProperty("Accept", "application/json");
				connection.setRequestProperty("Authorization", authorization);
				try {
					var output = connection.getOutputStream();
					output.write(new java.lang.String(body).getBytes("UTF-8"));
					output.close();
					var status = Number(connection.getResponseCode());
					var input = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
					var text = "";
					if (input != null) {
						var bytes = new java.io.ByteArrayOutputStream();
						var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 8192);
						var read;
						while ((read = input.read(buffer)) != -1) {
							bytes.write(buffer, 0, read);
							if (bytes.size() > MAX_RESPONSE_LENGTH) {
								fail("response too large from the token endpoint");
							}
						}
						input.close();
						text = String(new java.lang.String(bytes.toByteArray(), "UTF-8"));
					}
					return { status: status, text: text };
				} finally {
					connection.disconnect();
				}
			}
		};
	}

	var api = {
		DEFAULT_CALLBACK_BASE: DEFAULT_CALLBACK_BASE,
		platform: null
	};

	function platform() {
		if (api.platform == null) {
			api.platform = javaPlatform();
		}
		return api.platform;
	}

	function configured(name) {
		var value = platform().symbol(name);
		if (!isString(value) || trim(value).length == 0 || String(value).indexOf("${") != -1) {
			fail("symbol " + name + " is not configured");
		}
		return trim(value);
	}

	// application/x-www-form-urlencoded (RFC 6749 appendix B), also for the client id and secret of the Basic header
	// (RFC 6749 2.3.1)
	function formEncode(value) {
		return encodeURIComponent(String(value)).replace(/[!'()*]/g, function (c) {
			return "%" + c.charCodeAt(0).toString(16).toUpperCase();
		}).replace(/%20/g, "+");
	}

	/**
	 * The base of the callback pages for a value of lib_oauth.callback.base_url, as lib_UserManager_ui_ngx
	 * oauthCallbackBase: "" when the value is empty (or an environment variable left as %NAME%), null when it is not an
	 * http(s) base URL; trailing slashes and a /projects/lib_OAuth[/page] end are removed.
	 */
	api.callbackBase = function (value) {
		var text = value == null ? "" : trim(value);
		if (text === "" || /%[^%\s]*%/.test(text)) {
			return "";
		}
		text = text.replace(/\/+$/, "").replace(/\/projects\/lib_OAuth(?:\/[^\/]*)?$/, "").replace(/\/+$/, "");
		return CALLBACK_BASE.test(text) ? text : null;
	};

	/**
	 * The redirect URI of the OpenID sign-in for a value of lib_oauth.callback.base_url: the openid callback of
	 * GetOAuthCallbacks, <base>/projects/lib_OAuth/getToken.html (c8ocloud when the value is empty or invalid).
	 */
	api.redirectUri = function (symbolValue) {
		var base = api.callbackBase(symbolValue);
		return (base || DEFAULT_CALLBACK_BASE) + CALLBACK_PAGE;
	};

	/**
	 * Exchanges an authorization code at the token endpoint of the provider.
	 * Returns { ok: true, access_token, id_token } (id_token "" when the answer has none) or { ok: false, error }.
	 * The error never holds a token, a code or a secret.
	 */
	api.exchange = function (code) {
		try {
			if (!isString(code) || String(code).length == 0) {
				fail("authorization code is missing");
			}
			code = String(code);
			if (code.length > MAX_CODE_LENGTH || !CODE.test(code)) {
				fail("authorization code is invalid");
			}
			var clientId = configured("lib_oauth.openid.clientid");
			var secret = configured("lib_oauth.openid.clientsecret.secret");
			var provider = libOAuthJwt.openIdProviderConfiguration();
			if (!provider.ok) {
				fail(provider.error);
			}
			var redirectUri = api.redirectUri(platform().symbol("lib_oauth.callback.base_url"));
			var body = "grant_type=authorization_code" +
				"&code=" + formEncode(code) +
				"&redirect_uri=" + formEncode(redirectUri) +
				"&client_id=" + formEncode(clientId);
			var answer;
			try {
				answer = platform().postForm(provider.token_endpoint, body, platform().basic(formEncode(clientId), formEncode(secret)));
			} catch (e) {
				if (e instanceof CodeError) {
					throw e;
				}
				fail("cannot reach the token endpoint " + provider.token_endpoint);
			}
			var json = null;
			try {
				json = JSON.parse(answer.text);
			} catch (e) {
				json = null;
			}
			if (answer.status != 200) {
				var reason = json && isString(json.error) && /^[\x20-\x7E]{1,64}$/.test(json.error) ? ": " + json.error : "";
				fail("the token endpoint answered HTTP " + answer.status + reason);
			}
			if (json == null || typeof json !== "object") {
				fail("the answer of the token endpoint is not a JSON object");
			}
			if (!isString(json.access_token) || String(json.access_token).length == 0) {
				fail("the answer of the token endpoint has no access_token");
			}
			if (json.token_type != null && String(json.token_type).toLowerCase() !== "bearer") {
				fail("the token endpoint gave a token that is not a Bearer token");
			}
			return {
				ok: true,
				access_token: String(json.access_token),
				id_token: isString(json.id_token) ? String(json.id_token) : ""
			};
		} catch (e) {
			if (e instanceof CodeError) {
				return { ok: false, error: e.message };
			}
			return { ok: false, error: "code exchange failure: " + (e && e.message ? e.message : e) };
		}
	};

	api.formEncode = formEncode;
	api.javaPlatform = javaPlatform;

	return api;
})();
