/** @type {import('next').NextConfig} */
export default {
  reactStrictMode: true,
  // The dashboard never ships the API key to the browser: every call to the
  // guard happens in a server component or a server action.
  env: {},
};
