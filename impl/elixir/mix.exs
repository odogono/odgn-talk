defmodule NorthTalk.MixProject do
  use Mix.Project

  @version "0.7.0"
  @source_url "https://github.com/odogono/odgn-talk"

  def project do
    [
      app: :north_talk,
      version: @version,
      elixir: "~> 1.17",
      start_permanent: Mix.env() == :prod,
      elixirc_paths: elixirc_paths(Mix.env()),
      # Fetches the pinned reactor into priv/ (NorthTalk.Artifact).
      compilers: Mix.compilers() ++ [:north_talk_reactor],
      deps: deps(),
      description: "Runs NorthTalk Scripts in Elixir, on the Zig Core's wasm32-wasi reactor in Wasmex.",
      package: package(),
      source_url: @source_url,
      homepage_url: "https://northtalk.org",
      docs: docs()
    ]
  end

  defp deps do
    [
      {:wasmex, "~> 0.15.1"},
      {:jason, "~> 1.4"},
      {:decimal, ">= 3.2.1 and < 4.0.0"},
      {:ex_doc, "~> 0.40", only: :dev, runtime: false}
    ]
  end

  # The package ships no reactor: the north_talk_reactor compile step fetches
  # the pinned release and checks its SHA-256.
  defp package do
    [
      licenses: ["MIT"],
      links: %{"GitHub" => "#{@source_url}/tree/main/impl/elixir", "NorthTalk" => "https://northtalk.org"},
      files: ~w(lib mix.exs README.md CHANGELOG.md LICENSE)
    ]
  end

  defp docs do
    [
      main: "NorthTalk",
      extras: ["CHANGELOG.md"],
      source_ref: "elixir-v#{@version}",
      source_url_pattern: "#{@source_url}/blob/elixir-v#{@version}/impl/elixir/%{path}#L%{line}"
    ]
  end

  defp elixirc_paths(:test), do: ["lib", "test/support"]
  defp elixirc_paths(_), do: ["lib"]

  def application, do: [extra_applications: [:logger, :crypto, :ssl, :public_key]]
end
