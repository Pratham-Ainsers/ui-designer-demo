import { render, screen } from "@testing-library/react"
import App from "./App"

describe("App", () => {
  it("renders the heading and the start button", () => {
    render(<App />)
    expect(screen.getByRole("heading", { name: "UI Designer Demo" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Get started" })).toBeEnabled()
  })
})
