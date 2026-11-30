export type DetectedFields = {
  username: HTMLInputElement | null;
  password: HTMLInputElement | null;
  newPasswords: HTMLInputElement[];
  otp: HTMLInputElement | null;
};

export function detectLoginFields(): DetectedFields {
  const textTypes = new Set(["text", "email", "tel"]);
  const usernameHint = /user|login|e-?mail|account|identifier|phone|mobile|nick|benutzer/i;
  const strongUsernameHint = /user|login|identifier|account/i;
  const excludedHint = /search|query|coupon|promo|otp|one.?time|captcha|zip|postal|address|city|first.?name|last.?name|card|cvv|cvc|code|newsletter|subscribe/i;
  const otpHint = /\b(otp|totp|2fa|mfa|one.?time|verification.?code|auth(entication)?.?code|security.?code|two.?factor|token)\b|^code$|otp|totp/i;

  const tokens = (input: Element) => (input.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const labelText = (input: HTMLInputElement) => {
    const root = input.getRootNode();
    const labelledBy = (input.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => (root instanceof Document || root instanceof ShadowRoot ? root.getElementById(id)?.textContent : "") ?? "");
    return [...[...(input.labels ?? [])].map((label) => label.textContent ?? ""), ...labelledBy].join(" ");
  };
  const hints = (input: HTMLInputElement) => [input.name, input.id, input.placeholder, input.getAttribute("aria-label") ?? "", labelText(input)].join(" ");
  const visible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const fillable = (input: HTMLInputElement) => input.type !== "hidden" && !input.disabled && !input.readOnly && visible(input);
  const kindOf = (input: HTMLInputElement) => {
    const list = tokens(input);
    if (list.includes("one-time-code") || list.some((token) => token.startsWith("cc-"))) return "none";
    if (list.includes("new-password")) return "new-password";
    if (input.type === "password" || list.includes("current-password")) return "password";
    if (!textTypes.has(input.type)) return "none";
    if (list.includes("username") || list.includes("email") || input.type === "email") return "username";
    const text = hints(input);
    return !excludedHint.test(text) && usernameHint.test(text) ? "username" : "none";
  };
  const isOtp = (input: HTMLInputElement) => {
    if (!["text", "tel", "number", ""].includes(input.type)) return false;
    const list = tokens(input);
    if (list.includes("one-time-code")) return true;
    const text = hints(input);
    if (list.some((token) => token.startsWith("cc-")) || /cvv|cvc|csc|card/i.test(text)) return false;
    return otpHint.test(text) && (input.maxLength === -1 || (input.maxLength >= 4 && input.maxLength <= 10));
  };
  const shadowRoots = (root: Document | ShadowRoot): ShadowRoot[] =>
    [...root.querySelectorAll("*")].flatMap((element) => (element.shadowRoot === null ? [] : [element.shadowRoot, ...shadowRoots(element.shadowRoot)]));

  const inputs = [document, ...shadowRoots(document)].flatMap((root) => [...root.querySelectorAll("input")]).filter(fillable);
  const kinds = new Map(inputs.map((input) => [input, kindOf(input)]));
  const scopes = new Map<Node, HTMLInputElement[]>();
  for (const input of inputs) {
    const scope: Node = input.form ?? input.getRootNode();
    scopes.set(scope, [...(scopes.get(scope) ?? []), input]);
  }
  const groups: DetectedFields[] = [];
  for (const members of scopes.values()) {
    const password = members.find((input) => kinds.get(input) === "password") ?? null;
    const newPasswords = members.filter((input) => kinds.get(input) === "new-password");
    const anchor = password ?? newPasswords[0];
    if (anchor !== undefined) {
      const before = members.slice(0, members.indexOf(anchor));
      const username = before.findLast((input) => kinds.get(input) === "username") ?? before.findLast((input) => textTypes.has(input.type) && kindOf(input) !== "none") ?? null;
      groups.push({ username, password, newPasswords, otp: null });
      continue;
    }
    const usernames = members.filter((input) => kinds.get(input) === "username");
    const only = usernames[0];
    if (usernames.length === 1 && only !== undefined && (tokens(only).includes("username") || tokens(only).includes("webauthn") || strongUsernameHint.test(hints(only)))) {
      groups.push({ username: only, password: null, newPasswords, otp: null });
    }
  }
  const taken = new Set(groups.flatMap((group) => [group.username, group.password, ...group.newPasswords]));
  const otp = inputs.find((input) => !taken.has(input) && isOtp(input)) ?? null;
  const best = groups.find((group) => group.password !== null) ?? groups.find((group) => group.newPasswords.length > 0) ?? groups[0];
  return { username: best?.username ?? null, password: best?.password ?? null, newPasswords: best?.newPasswords ?? [], otp };
}
