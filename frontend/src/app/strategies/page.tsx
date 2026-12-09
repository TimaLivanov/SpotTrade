import { redirect } from "next/navigation";

/**
 * Strategies are no longer edited by hand: a bot picks one of the built-in
 * strategies and that is it. The route stays so old links and bookmarks land
 * on the bot form instead of a 404.
 */
export default function StrategiesPage() {
  redirect("/bots");
}
