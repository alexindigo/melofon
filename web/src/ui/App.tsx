export function App() {
  return (
    <main class='welcome'>
      <img
        class='welcome__crystal'
        src={new URL('../assets/logo_set_256.png', import.meta.url).href}
        width='256'
        height='256'
        alt=''
      />
      <h1>Melofon</h1>
    </main>
  );
}
