// Vite's ?raw imports, used by unit tests to read config files as text.
declare module '*?raw' {
  const text: string
  export default text
}
