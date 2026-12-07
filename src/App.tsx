import { Button } from "@/components/ui/button"

function App() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 p-8">
      <h1 className="text-2xl font-semibold">UI Designer Demo</h1>
      <p className="text-muted-foreground">
        Run <code>/ui-designer &lt;spec.md&gt;</code> to generate components here.
      </p>
      <Button>Get started</Button>
    </main>
  )
}

export default App
