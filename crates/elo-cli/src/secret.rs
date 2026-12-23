// The contract and diagnostic report share the credential policy from bot-text-scan.ts.
use std::sync::LazyLock;

use regex::Regex;
use url::form_urlencoded;

macro_rules! pattern {
    ($vis:vis $name:ident, $regex:literal) => {
        $vis static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($regex).expect("valid regex"));
    };
}

pattern!(pub(crate) ENV_REFERENCE, r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}");
pattern!(pub(crate) KEY_BEGIN, r"-----BEGIN [A-Z0-9 ]+-----");
pattern!(pub(crate) KEY_END, r"-----END [A-Z0-9 ]+-----");
pattern!(pub(crate) URL_QUERY, r#"(?i)\b([a-z][a-z0-9+.-]*://)(?:[^\s/@"'`<>]+@)?([^\s?#"'`<>]*)\?[^\s#"'`<>]*"#);
pattern!(
    AUTH_REFERENCE,
    r#"(?i)(?:(?-u:\b)(?:Bearer|Basic) +)?(?:"\$\{[A-Za-z_][A-Za-z0-9_]*\}"|'\$\{[A-Za-z_][A-Za-z0-9_]*\}'|\$\{[A-Za-z_][A-Za-z0-9_]*\})"#
);
pattern!(CAMEL_CASE, r"([a-z0-9])([A-Z])");
pattern!(
    SECRET_LINE,
    r"(?i)\b(passwords?|passwd|passcodes?|pins?|api ?keys?|secrets?|tokens?|private ?keys?|cookies?|credentials?|authorization)\b.*?(:|=|\bis\b)\s*\S|\bbearer\s+\S"
);
pattern!(
    SECRET_SHAPE,
    r"(?-u:\b)(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|xox[abeprs]-[A-Za-z0-9_-]{8,}|xapp-[A-Za-z0-9_-]{8,}|gh[oprsu]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{20,}|tvly-[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}|hooks\.slack\.com/services/[A-Za-z0-9_/]{8,})"
);
pattern!(URL_LOGIN, r"://[^\s/:@]+:[^\s/@]+@");
pattern!(
    NAMED_SECRET,
    r#"(?i)(?:密码|口令|密钥|私钥|秘钥|令牌|token|api[\s_-]?key|access[\s_-]?key|secret|password|passwd|pwd|passphrase)\s*(?:是|为|=|:|：|is|was)\s*["'“‘「]?[^\s"'”’」，。,;；]{3,}"#
);
pattern!(
    ASSIGNED_SECRET,
    r#"(?i)\b(?:[A-Z_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)|authorization|passwd|pwd|api[_-]?key)\s*[:=]\s*[^\s,;]+"#
);
pattern!(
    ENV_ASSIGNMENT,
    r#"(?:^|[^\w$])((?:[A-Z0-9]+_)*(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD))\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|([^\s"'`;,]+))"#
);
pattern!(
    DECLARATION,
    r"^\s*(?:export\s+)?(?:const|let|var|enum|readonly|static|final|val)\b"
);
pattern!(
    PLAIN_VALUE,
    r"^(?:[0-9]+(?:\.[0-9]+)?|[A-Za-z]+(?:[_.-][A-Za-z]+)*|Key[A-Z]|Digit[0-9]|Numpad\w+|F[0-9]{1,2}|Arrow(?:Up|Down|Left|Right))$"
);

fn words(line: &str) -> String {
    CAMEL_CASE
        .replace_all(line, "$1 $2")
        .replace(['-', '_'], " ")
}

fn env_secret(line: &str) -> bool {
    ENV_ASSIGNMENT.captures_iter(line).any(|entry| {
        let value = (3..=6)
            .find_map(|index| entry.get(index))
            .map_or("", |m| m.as_str());
        if value.is_empty() || value.starts_with(['$', '=', ':']) {
            return false;
        }
        if matches!(&entry[2], "PASSWORD" | "PASSWD" | "PASS" | "PWD") {
            return !((&entry[1] == "PASS" || DECLARATION.is_match(line))
                && PLAIN_VALUE.is_match(value));
        }
        let length = value.encode_utf16().count();
        let digits = value.bytes().any(|byte| byte.is_ascii_digit());
        let letters = value.bytes().any(|byte| byte.is_ascii_alphabetic());
        length >= 8
            && !value.bytes().all(|byte| byte.is_ascii_digit())
            && ((letters && digits)
                || (length >= 20 && value.bytes().any(|b| !b.is_ascii_alphabetic() && b != b'_')))
    })
}

fn secret_query_parameter(line: &str) -> bool {
    const NAMES: &[&str] = &[
        "key",
        "apikey",
        "token",
        "secret",
        "password",
        "passwd",
        "pwd",
        "sig",
        "signature",
        "auth",
        "credential",
        "credentials",
    ];
    line.split_whitespace().any(|word| {
        let Some((_, query)) = word
            .split_once("://")
            .and_then(|(_, url)| url.split_once('?'))
        else {
            return false;
        };
        let query = query.split('#').next().unwrap_or_default();
        form_urlencoded::parse(query.as_bytes()).any(|(name, value)| {
            !value.is_empty()
                && words(&name)
                    .to_ascii_lowercase()
                    .split(|ch: char| ch.is_whitespace() || ch == '.')
                    .any(|part| NAMES.contains(&part))
        })
    })
}

pub(crate) fn named_or_standard_secret(text: &str) -> bool {
    NAMED_SECRET.is_match(text)
        || ASSIGNED_SECRET.is_match(text)
        || URL_LOGIN.is_match(text)
        || SECRET_SHAPE.is_match(text)
}

pub(crate) fn line_holds_secret(line: &str) -> bool {
    let without_query = URL_QUERY.replace_all(line, "$1$2?…");
    [line, without_query.as_ref()].into_iter().any(|text| {
        SECRET_LINE.is_match(&words(text)) || env_secret(text) || named_or_standard_secret(text)
    }) || secret_query_parameter(line)
}

pub(crate) fn contract_literal_holds_secret(text: &str) -> bool {
    let literal = AUTH_REFERENCE.replace_all(text, "");
    literal.contains("-----BEGIN ") || line_holds_secret(&literal)
}
