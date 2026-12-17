defmodule NorthTalk.LiveRunsTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{HostError, ObjectKind, TestTransport, TestWire}
  @now ~U[2026-12-17 00:00:00Z]

  defp row(script, n, status, target \\ nil),
    do: %{id: "#{script}/r#{n}", script: script, status: status, target: target}

  defp pump(group, ms, slice \\ 0),
    do: NorthTalk.pump!(group, now: DateTime.add(@now, ms, :millisecond), fuel_slice: slice)

  defp frames do
    receive do
      {:exchange, m, reply} -> [{m, Map.delete(Map.new(reply), "ref")} | frames()]
    after
      0 -> []
    end
  end

  defp start_recording(scenario \\ :ok) do
    observer = self()

    capture = fn _, bytes, next ->
      request = TestWire.decode(bytes)
      m = request["m"]

      {:ok, reply} =
        if m == "live-runs" and scenario == :oom do
          {:ok, Jason.encode!(%{ref: request["ref"], err: %{kind: "protocol error", detail: "out of memory"}})}
        else
          next.()
        end

      send(observer, {:exchange, m, TestWire.decode(reply)})
      {:ok, reply}
    end

    {:ok, owner} = NorthTalk.start_link(drive: :manual, transport: TestTransport, on_exchange: capture)
    owner
  end

  defp finish_recording(owner, count, key \\ "ok") do
    GenServer.stop(owner)
    {reads, rest} = Enum.split_with(frames(), fn {m, _} -> m == "live-runs" end)
    assert length(reads) == count

    for {_, reply} <- reads do
      assert Map.keys(reply) == [key]
      if key == "err", do: assert(reply["err"]["detail"] == "out of memory")
    end

    rest
  end

  defp doors(trace, wait, read) do
    owner = start_recording()
    g = NorthTalk.new_group!(owner, "g", trace: trace)
    kind = ObjectKind.new("door", props: %{})
    p = NorthTalk.object!(g, kind, "p", nil)
    a = NorthTalk.object!(g, kind, "A", nil, parent: p)
    b = NorthTalk.object!(g, kind, "B", nil, parent: p)

    NorthTalk.load!(g, "doors", "on start\n send work to other#{wait}\nend start\non work\n wait 100 ms\nend work",
      owner: p,
      objects: %{"other" => b}
    )

    NorthTalk.deliver!(g, a, "start", [])
    if read, do: assert(NorthTalk.live_runs!(g) == [])
    pump(g, 0)

    if read do
      both = [row("doors", 1, "suspended", {"door", "A"}), row("doors", 2, "suspended", {"door", "B"})]
      want = if wait == "", do: tl(both), else: both
      assert {:ok, ^want} = NorthTalk.live_runs(g)
      assert NorthTalk.live_runs!(g) == want
    end

    pump(g, 100)
    if read, do: assert(NorthTalk.live_runs!(g) == [])
    finish_recording(owner, if(read, do: 4, else: 0))
  end

  for trace <- [false, true] do
    @trace trace
    test "nested Target identities and unchanged frames with trace=#{trace}" do
      for wait <- [" and wait", ""] do
        assert doors(@trace, wait, true) == doors(@trace, wait, false)
      end
    end

    test "membership, order and Restore with trace=#{trace}" do
      assert membership(@trace, true) == membership(@trace, false)
    end
  end

  defp membership(trace, read) do
    owner = start_recording()
    g = NorthTalk.new_group!(owner, "g", trace: trace)
    lib = NorthTalk.compile_library!(owner, "unused", "1", "function label\n return 1\nend label", [])
    NorthTalk.add_library!(g, lib)
    NorthTalk.load!(g, "z/room", "on work, queued\n wait 1 s\nend work", [])
    for _ <- 1..10, do: NorthTalk.deliver!(g, "z/room", "work", [])
    pump(g, 0)
    rows = for n <- 1..10, do: row("z/room", n, if(n == 1, do: "suspended", else: "parked"))
    saved = NorthTalk.save!(g)
    full = NorthTalk.restore!(owner, "full", saved, libraries: [lib], trace: trace)
    if read, do: assert(NorthTalk.live_runs!(full.group) == rows)
    pump(full.group, 1000)
    partial = NorthTalk.restore!(owner, "vars", saved, mismatch: :variables_only, trace: trace)
    assert partial.variables_only
    if read, do: assert(NorthTalk.live_runs!(partial.group) == [])
    pump(partial.group, 1000)
    observer = self()

    get = fn _ ->
      if read, do: send(observer, {:reentered, NorthTalk.live_runs(g)})
      {:ok, 1}
    end

    kind = ObjectKind.new("service", props: %{"poke" => [get: get]})
    o = NorthTalk.object!(g, kind, "x", nil)

    NorthTalk.load!(
      g,
      "a",
      "on make\n put the poke of me into n\n return given\n  wait 1 s\n end given\nend make\non work\n wait 100 ms\nend work",
      owner: o
    )

    made = NorthTalk.request_pump!(g, "a", "make", [], now: @now)
    if read, do: assert_received({:reentered, {:error, %HostError{code: "reentrant call"}}})
    fun = NorthTalk.await!(made.pending, 0).value
    NorthTalk.call_pump!(g, fun, [], now: @now)
    NorthTalk.deliver!(g, "a", "work", [])
    pump(g, 0)
    NorthTalk.deliver!(g, "z/room", "work", [])
    NorthTalk.stop!(g, "z/room", "done")
    independent = row("a", 2, "suspended")
    if read, do: assert(NorthTalk.live_runs!(g) == rows ++ [independent, row("a", 3, "suspended", {"service", "x"})])
    NorthTalk.hold_target!(g, o)
    assert %{state: "idle"} = pump(g, 100)
    NorthTalk.cancel_target!(g, o)
    if read, do: assert(NorthTalk.live_runs!(g) == [independent, row("a", 3, "ready", {"service", "x"})])
    pump(g, 100)
    if read, do: assert(NorthTalk.live_runs!(g) == [independent])
    pump(g, 1000)
    NorthTalk.load!(g, "spin", "on spin\n repeat forever\n end repeat\nend spin", [])
    NorthTalk.deliver!(g, "spin", "spin", [])
    assert %{state: "sliced"} = pump(g, 1000, 50)
    if read, do: assert(NorthTalk.live_runs!(g) == [row("spin", 1, "preempted")])
    NorthTalk.stop!(g, "spin", "done")
    pump(g, 1000)
    if read, do: assert(NorthTalk.live_runs!(g) == [])
    finish_recording(owner, if(read, do: 7, else: 0))
  end

  test "a recoverable read failure leaves the next Pump unchanged" do
    assert recover(true) == recover(false)
  end

  defp recover(read) do
    owner = start_recording(:oom)
    g = NorthTalk.new_group!(owner, "g", trace: true)
    NorthTalk.load!(g, "s", "on work\n wait 1 s\nend work", [])
    NorthTalk.deliver!(g, "s", "work", [])
    pump(g, 0)

    if read do
      assert {:error, %HostError{code: "protocol error"}} = NorthTalk.live_runs(g)
    end

    pump(g, 1000)
    finish_recording(owner, if(read, do: 1, else: 0), "err")
  end

  for scenario <- [:old, :trap, :transport] do
    @scenario scenario
    test "read failure #{@scenario}" do
      Process.flag(:trap_exit, true)
      observer = self()

      exchange = fn _, bytes, next ->
        case Map.new(TestWire.decode(bytes)) do
          %{"m" => "live-runs"} ->
            send(observer, :queried)

            case @scenario do
              :trap -> {:error, {:trap, :injected}}
              :transport -> {:error, :injected_loss}
              :old -> next.()
            end

          _ ->
            next.()
        end
      end

      hide = if @scenario == :old, do: ["live-runs-v1"], else: []
      {:ok, owner} = NorthTalk.start_link(drive: :manual, transport: TestTransport, hide: hide, on_exchange: exchange)
      g = NorthTalk.new_group!(owner, "g", [])
      assert {:error, %HostError{} = e} = NorthTalk.live_runs(g)

      case @scenario do
        :old ->
          assert {e.code, e.detail} == {"incompatible core", "live-runs-v1 required"}
          refute_received :queried

        scenario when scenario in [:transport, :trap] ->
          assert e.code == "instance lost"
      end

      if @scenario == :old do
        assert %{state: "idle", fuel_used: 0, reports: []} = pump(g, 0)
        GenServer.stop(owner)
      end
    end
  end
end
