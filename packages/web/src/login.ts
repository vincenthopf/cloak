import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles.css";

const error = document.getElementById("login-error");
if (error !== null && new URLSearchParams(location.search).has("failed")) error.hidden = false;
