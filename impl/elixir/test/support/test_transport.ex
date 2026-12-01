defmodule NorthTalk.TestTransport do
  @moduledoc false
  @behaviour NorthTalk.Transport

  alias NorthTalk.Transport

  defstruct [:wasm, :hide, :on_exchange]

  @impl true
  def start(opts) do
    {hide, opts} = Keyword.pop(opts, :hide, [])
    {on_start, opts} = Keyword.pop(opts, :on_start)
    {on_exchange, opts} = Keyword.pop(opts, :on_exchange)

    with {:ok, wasm} <- Transport.Wasi.start(opts) do
      if on_start, do: on_start.(wasm)
      {:ok, %__MODULE__{wasm: wasm, hide: hide, on_exchange: on_exchange}}
    end
  end

  @impl true
  def exchange(%__MODULE__{} = t, bytes) do
    next = fn ->
      with {:ok, reply} <- Transport.exchange(t.wasm, bytes) do
        {:ok, maybe_hide(t.hide, bytes, reply)}
      end
    end

    if t.on_exchange, do: t.on_exchange.(t, bytes, next), else: next.()
  end

  @impl true
  def memory_bytes(%__MODULE__{wasm: wasm}), do: Transport.memory_bytes(wasm)

  @impl true
  def stop(%__MODULE__{wasm: wasm}), do: Transport.stop(wasm)

  def raw(%__MODULE__{wasm: wasm}, frame) do
    {:ok, reply} = Transport.exchange(wasm, Jason.encode!(frame))
    %{"ok" => _} = Jason.decode!(reply)
  end

  defp maybe_hide([], _bytes, reply), do: reply

  defp maybe_hide(hide, bytes, reply) do
    if NorthTalk.TestWire.decode(bytes)["m"] == "hello" do
      reply
      |> Jason.decode!()
      |> update_in(["ok", "features"], &(&1 -- hide))
      |> Jason.encode!()
    else
      reply
    end
  end
end
