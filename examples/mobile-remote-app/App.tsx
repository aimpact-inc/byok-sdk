import { mount } from "nsh";
import { MobileRemoteApp } from "./src/shell/PhoneShell.tsx";

export default function App() {
  return <MobileRemoteApp />;
}

mount(() => <App />);
