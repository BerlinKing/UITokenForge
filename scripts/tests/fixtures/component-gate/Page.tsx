import { Button } from "./lib/Button";
export function Page({ styles }) {
  return <>
    <Button className="ml-auto rounded-lg" />
    <Button className={styles} />
  </>;
}
