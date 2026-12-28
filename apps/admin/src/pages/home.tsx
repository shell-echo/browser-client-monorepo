import { Link } from "react-router"
import { buttonVariants } from "@browser-client/ui/components/button"
import { RepositoryLink } from "@browser-client/ui/components/repository-link"
import { ThemeSwitcher } from "@browser-client/ui/components/theme-switcher"
import { PROJECT_REPOSITORY_TITLE, PROJECT_REPOSITORY_URL } from "@/lib/project"

export default function HomePage() {
  return (
    <>
      <div className="relative grid min-h-svh place-items-center px-6 py-20">
        <div className="absolute top-4 right-4">
          <ThemeSwitcher />
        </div>
        <main className="max-w-full min-w-0 space-y-3 text-center">
          <h1 className="text-3xl font-semibold tracking-tight">Overview</h1>
          <p className="flex justify-center">
            <RepositoryLink href={PROJECT_REPOSITORY_URL} title={PROJECT_REPOSITORY_TITLE} className="size-9 rounded-md" />
          </p>
        </main>
      </div>
      <nav aria-label="Admin templates" className="fixed inset-x-0 bottom-6 flex justify-center gap-3">
        <Link to="/login" className={buttonVariants({ variant: "outline", size: "sm" })}>
          Login template
        </Link>
        <Link to="/dashboard" className={buttonVariants({ variant: "outline", size: "sm" })}>
          Dashboard template
        </Link>
      </nav>
    </>
  )
}
