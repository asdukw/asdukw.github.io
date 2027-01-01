import { Outlet } from "react-router";
import { Header } from "./Header";
import { Footer } from "./Footer";
import { ScrollToTop } from "@/components/ScrollToTop";

export function Layout() {
	return (
		<div className="flex min-h-screen flex-col bg-background text-foreground">
			<ScrollToTop />
			<Header />
			<main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:py-9">
				<Outlet />
			</main>
			<Footer />
		</div>
	);
}
