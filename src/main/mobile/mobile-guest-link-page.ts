import { randomBytes } from "node:crypto";

/** Same-origin viewer for direct Electron links, including packaged builds without Web Remote assets. */
export function guestLinkPage() {
  const nonce = randomBytes(16).toString("base64");
  return {
    contentSecurityPolicy: `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    html: `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>ELO Guest Conversation</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { font: 1rem system-ui; max-width: 48rem; margin: auto; padding: 1.5rem; }
  p { white-space: pre-wrap; overflow-wrap: anywhere; }
  form, label { display: grid; gap: 0.5rem; }
  [hidden] { display: none; }
  input, textarea, button { font: inherit; padding: 0.5rem; }
  article { border-bottom: 1px solid GrayText; margin-bottom: 1rem; }
</style>
<main>
  <h1 id="title">Guest Conversation</h1>
  <p id="notice" role="status"></p>
  <section id="transcript" aria-label="Conversation"></section>
  <form id="message" hidden>
    <label>Name (optional)<input id="name" maxlength="200"></label>
    <label>Message<textarea id="text" rows="4" maxlength="8000" required></textarea></label>
    <button type="submit">Suggest message for approval</button>
  </form>
</main>
<script nonce="${nonce}">
  const token = location.pathname.split("/")[2];
  const endpoint = "/v1/guest/" + token;
  const title = document.getElementById("title");
  const transcript = document.getElementById("transcript");
  const notice = document.getElementById("notice");
  const form = document.getElementById("message");
  const name = document.getElementById("name");
  const text = document.getElementById("text");
  const submit = form.querySelector("button");
  let ended = false;

  async function request(path, options) {
    const response = await fetch(endpoint + path, { ...options, credentials: "omit", cache: "no-store" });
    if (response.status === 404 || response.status === 410) {
      ended = true;
      title.textContent = "Guest Conversation";
      transcript.replaceChildren();
      form.hidden = true;
      throw new Error("This guest link has expired, been revoked, or is unavailable.");
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The Mac could not complete this request.");
    return result;
  }

  async function refresh() {
    try {
      const thread = await request("/thread");
      if (ended) return;
      title.textContent = thread.title;
      transcript.replaceChildren(...thread.messages.map(({ author, text }) => {
        const article = document.createElement("article");
        const heading = document.createElement("strong");
        const message = document.createElement("p");
        heading.textContent = author;
        message.textContent = text;
        article.append(heading, message);
        return article;
      }));
      form.hidden = false;
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      if (!ended) setTimeout(refresh, 10000);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (ended || submit.disabled || !text.value.trim()) return;
    submit.disabled = true;
    const draft = text.value;
    try {
      await request("/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authorName: name.value.trim() || undefined, text: draft }),
      });
      if (text.value === draft) text.value = "";
      if (!ended) notice.textContent = "Message pending owner approval.";
    } catch (error) {
      notice.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  refresh();
</script>
</html>`,
  };
}
