defmodule NorthTalk.OwnerTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{HostError, LoadError, Result, ScriptError}

  @source """
  on plus a, b
    return a + b
  end plus

  on boom
    return 1 / 0
  end boom

  on spin n
    put 0 into total
    repeat for each i in 1..n
      put total + i into total
    end repeat
    return total
  end spin
  """

  setup do
    owner = start_supervised!({NorthTalk, []})
    group = NorthTalk.new_group!(owner, "g", [])
    "s" = NorthTalk.load!(group, "s", @source, [])
    %{owner: owner, group: group}
  end

  test "hello reports the Zig Core", %{owner: owner} do
    assert %{"core" => "zig/" <> _, "saveFormat" => "zig/" <> _} = NorthTalk.versions(owner)
  end

  test "a request returns the Handler's result and its report", %{group: group} do
    assert {:ok, %Result{value: value, delivery: "d" <> _, report: report}} =
             NorthTalk.request(group, "s", "plus", [1, Decimal.new("2.50")])

    assert Decimal.equal?(value, Decimal.new("3.50"))
    assert Decimal.to_string(value) == "3.50"
    assert %{"kind" => "run end", "outcome" => "completed", "fuel" => fuel} = report
    assert fuel > 0
  end

  test "random draws from the Group's seed", %{owner: owner} do
    source = "on roll\n  return [random(6), random(6), random(6)]\nend roll\n"

    roll = fn seed ->
      group = NorthTalk.new_group!(owner, "dice-#{System.unique_integer([:positive])}", seed: seed)
      "dice" = NorthTalk.load!(group, "dice", source, [])
      {:ok, %Result{value: value}} = NorthTalk.request(group, "dice", "roll")
      value
    end

    assert roll.(42) == [3, 6, 4]
    assert roll.(0) == [1, 6, 1]
    assert roll.(18_446_744_073_709_551_615) == roll.(18_446_744_073_709_551_615)
    assert {:error, %HostError{code: "invalid value"}} = NorthTalk.new_group(owner, "bad", seed: -1)
  end

  test "a Run that errors is a ScriptError", %{group: group} do
    assert {:error, %ScriptError{outcome: "errored", error: %{"code" => "division by zero"}}} =
             NorthTalk.request(group, "s", "boom")
  end

  test "an unhandled message is a ScriptError", %{group: group} do
    assert {:error, %ScriptError{outcome: "unhandled"}} = NorthTalk.request(group, "s", "nope")
  end

  test "a load error carries the diagnostics", %{group: group} do
    assert {:error,
            %LoadError{
              diagnostics: [%{"code" => "unexpected token", "line" => 3, "col" => 1, "endLine" => 3, "endCol" => 4}]
            }} = NorthTalk.load(group, "bad", "on x\n  return (\nend x\n")
  end

  test "forbid_suspension refuses a wait at load, and the same source loads without it", %{group: group} do
    waits = "on t\n  wait 1 s\nend t\n"

    assert {:error, %LoadError{diagnostics: [%{"code" => "can't suspend here", "line" => 2}]}} =
             NorthTalk.load(group, "strict", waits, forbid_suspension: true)

    assert {:ok, "loose"} = NorthTalk.load(group, "loose", waits)
  end

  test "Host misuse is a HostError and the owner carries on", %{group: group} do
    assert {:error, %HostError{code: "invalid value"}} = NorthTalk.deliver(group, "missing", "plus", [1, 2])
    assert {:error, %HostError{code: "invalid value"}} = NorthTalk.request(group, "s", "plus", [1.5, 2])
    assert {:ok, %Result{value: 3}} = NorthTalk.request(group, "s", "plus", [1, 2])
  end

  test "a long Run is driven across many Fuel Slices", %{owner: owner} do
    group = NorthTalk.new_group!(owner, "long", [])
    NorthTalk.load!(group, "s", @source, [])
    me = self()
    spawn(fn -> send(me, {:long, NorthTalk.request(group, "s", "spin", [20_000], 30_000)}) end)
    # Another Group of the same owner progresses while the long one is sliced.
    {:ok, %Result{value: 3}} =
      NorthTalk.request(NorthTalk.Group.__struct__(owner: owner, name: "g"), "s", "plus", [1, 2])

    assert_receive {:long, {:ok, %Result{value: 200_010_000}}}, 30_000
  end

  test "deliver returns on acceptance, and the report follows", %{group: _} do
    owner = start_supervised!({NorthTalk, reports_to: self(), name: :reporting}, id: :reporting)
    group = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(group, "s", @source, [])
    assert {:ok, delivery} = NorthTalk.deliver(group, "s", "plus", [2, 3])
    assert_receive {:north_talk, ^group, %{"kind" => "run end", "delivery" => ^delivery, "result" => 5}}
  end

  test "Libraries compile once and are added to Groups", %{owner: owner} do
    lib = NorthTalk.compile_library!(owner, "util", "1", "function twice x\n  return x * 2\nend twice\n", [])

    for name <- ["a", "b"] do
      group = NorthTalk.new_group!(owner, name, [])
      :ok = NorthTalk.add_library!(group, lib)
      NorthTalk.load!(group, "s", "use twice from util\non go x\n  return twice(x)\nend go\n", [])
      assert {:ok, %Result{value: 42}} = NorthTalk.request(group, "s", "go", [21])
    end
  end

  test "manual driving runs nothing until the caller Pumps" do
    owner = start_supervised!({NorthTalk, drive: :manual}, id: :manual)
    group = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(group, "s", @source, [])
    task = Task.async(fn -> NorthTalk.request(group, "s", "plus", [1, 2]) end)
    refute Task.yield(task, 100)
    now = ~U[2026-10-10 12:00:00.250Z]
    assert {:ok, %{state: "idle", reports: reports}} = NorthTalk.pump(group, now: now)
    assert Enum.any?(reports, &(&1["kind"] == "run end"))
    assert {:ok, %Result{value: 3}} = Task.await(task)

    assert {:error, %HostError{code: "clock backwards"}} =
             NorthTalk.pump(group, now: ~U[2026-10-10 11:00:00Z])
  end

  test "independent owners run concurrently" do
    results =
      1..4
      |> Task.async_stream(fn i ->
        {:ok, owner} = NorthTalk.start_link()
        group = NorthTalk.new_group!(owner, "g", [])
        NorthTalk.load!(group, "s", @source, [])
        {:ok, %Result{value: v}} = NorthTalk.request(group, "s", "plus", [i, i])
        NorthTalk.close(owner)
        v
      end)
      |> Enum.map(fn {:ok, v} -> v end)

    assert results == [2, 4, 6, 8]
  end

  test "a lost instance fails waiting requests and stops the owner" do
    Process.flag(:trap_exit, true)
    {:ok, owner} = NorthTalk.start_link(drive: :manual)
    group = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(group, "s", @source, [])
    task = Task.async(fn -> NorthTalk.request(group, "s", "plus", [1, 2]) end)
    Process.sleep(50)
    %{transport: %{pid: wasm}} = :sys.get_state(owner)
    GenServer.stop(wasm)
    catch_exit(NorthTalk.pump(group))
    assert {:error, %HostError{code: "instance lost"}} = Task.await(task)
    assert_receive {:EXIT, ^owner, {:shutdown, {:instance_lost, _}}}
  end

  test "every Group operation returns group closed after close_group without crashing Owner" do
    owner = start_supervised!({NorthTalk, drive: :manual}, id: make_ref())
    sibling = NorthTalk.new_group!(owner, "sibling", [])
    NorthTalk.load!(sibling, "s", @source, [])

    closed = NorthTalk.new_group!(owner, "closed", [])
    kind = NorthTalk.ObjectKind.new("item")
    NorthTalk.define_object_kind!(owner, kind)
    obj = NorthTalk.object!(closed, kind, "1", :native)
    lib = NorthTalk.compile_library!(owner, "util", "1.0.0", "function one\n  return 1\nend one\n", [])
    NorthTalk.load!(closed, "s", "on fn_val\n  return given x: x\nend fn_val\n", [])
    req = NorthTalk.send_request!(closed, "s", "fn_val", [])
    NorthTalk.pump!(closed, [])
    {:ok, %Result{value: fun}} = NorthTalk.await(req)

    assert :ok = NorthTalk.close_group(closed)

    ops = [
      object: fn -> NorthTalk.object(closed, kind, "2", :native) end,
      object_by_id: fn -> NorthTalk.object_by_id(closed, "item", "1") end,
      set_parent: fn -> NorthTalk.set_parent(closed, obj, nil) end,
      dispose: fn -> NorthTalk.dispose(closed, obj) end,
      load: fn -> NorthTalk.load(closed, "other", @source) end,
      add_library: fn -> NorthTalk.add_library(closed, lib) end,
      replace_library: fn -> NorthTalk.replace_library(closed, lib) end,
      libraries: fn -> NorthTalk.libraries(closed) end,
      deliver: fn -> NorthTalk.deliver(closed, "s", "ping") end,
      broadcast: fn -> NorthTalk.broadcast(closed, "ping") end,
      decide: fn -> NorthTalk.decide(closed, "s", "check") end,
      decide_broadcast: fn -> NorthTalk.decide_broadcast(closed, "check") end,
      request: fn -> NorthTalk.request(closed, "s", "ping") end,
      send_request: fn -> NorthTalk.send_request(closed, "s", "ping") end,
      call: fn -> NorthTalk.call(closed, fun, [1]) end,
      request_pump: fn -> NorthTalk.request_pump(closed, "s", "ping") end,
      call_pump: fn -> NorthTalk.call_pump(closed, fun, [1]) end,
      explain: fn -> NorthTalk.explain(closed, 1, "number") end,
      pump: fn -> NorthTalk.pump(closed) end,
      stop: fn -> NorthTalk.stop(closed, "s") end,
      reload: fn -> NorthTalk.reload(closed, "s", @source) end,
      extend: fn -> NorthTalk.extend(closed, "s", "on extra\nend extra\n") end,
      save: fn -> NorthTalk.save(closed) end,
      settle: fn -> NorthTalk.settle(closed, "c1", :reissue) end,
      close_group: fn -> NorthTalk.close_group(closed) end
    ]

    for {name, op} <- ops do
      assert {:error, %HostError{code: "group closed"}} = op.(),
             "expected #{name} on closed group to return group closed"
    end

    assert Process.alive?(owner)
    pending = NorthTalk.send_request!(sibling, "s", "plus", [2, 3])
    NorthTalk.pump!(sibling, [])
    assert {:ok, %Result{value: 5}} = NorthTalk.await(pending)
  end

  # A suspending Operation that blocks until told, and one that defers.
  @suspending "on pause\n  ask t to pause and wait\n  return it\nend pause\non hold\n  ask t to hold and wait\n  return it\nend hold\n"

  defp suspending_groups(drive) do
    me = self()
    owner = start_supervised!({NorthTalk, drive: drive}, id: make_ref())

    cap =
      NorthTalk.Capability.from_functions("timed", %{
        "pause" =>
          {[mode: :suspending, result: "text"],
           fn [], call ->
             send(me, {:task, call.binding, self()})
             receive do: (:go -> {:ok, "late"})
           end},
        "hold" => {[mode: :suspending, result: "text"], fn [], call -> {:defer, {:held, call.binding}} end}
      })

    :ok = NorthTalk.define_capability!(owner, cap)

    for name <- ["g1", "g2"] do
      group = NorthTalk.new_group!(owner, name, [])
      NorthTalk.load!(group, "s", @suspending, grants: %{"t" => NorthTalk.grant!(owner, "timed", binding: name)})
      NorthTalk.load!(group, "m", @source, [])
      group
    end
    |> then(fn [g1, g2] -> {owner, g1, g2} end)
  end

  # Starts both suspending calls in `group` and waits until each is held.
  # Returns the blocked Task and both pending requests.
  defp suspend(owner, group, pump?) do
    pause = NorthTalk.send_request!(group, "s", "pause", [])
    hold = NorthTalk.send_request!(group, "s", "hold", [])
    if pump?, do: NorthTalk.pump!(group, [])
    name = group.name
    assert_receive {:task, ^name, pid}
    wait_until(fn -> Map.has_key?(:sys.get_state(owner).deferred, {:held, name}) end)
    {pid, pause, hold}
  end

  defp wait_until(check, tries \\ 100) do
    cond do
      check.() -> :ok
      tries == 0 -> flunk("condition never held")
      true -> Process.sleep(10) && wait_until(check, tries - 1)
    end
  end

  defp assert_nothing_left(owner, name) do
    state = :sys.get_state(owner)
    refute Enum.any?(Map.keys(state.calls), &match?({^name, _}, &1))
    refute Enum.any?(Map.values(state.monitors), &match?({^name, _}, &1))
    refute Enum.any?(Map.values(state.deferred), &match?({^name, _}, &1))
    refute Enum.any?(Map.keys(state.bindings), &match?({^name, _, _}, &1))
  end

  test "close_group stops a Group's suspending calls and the Owner carries on (auto drive)" do
    {owner, g1, g2} = suspending_groups(:auto)
    {pid, _, _} = suspend(owner, g1, false)
    ref = Process.monitor(pid)

    assert :ok = NorthTalk.close_group(g1)
    assert_receive {:DOWN, ^ref, :process, ^pid, :killed}
    assert_nothing_left(owner, "g1")

    assert {:error, :unknown_ref} = NorthTalk.answer(owner, {:held, "g1"}, "late")
    assert {:error, :unknown_ref} = NorthTalk.fail(owner, {:held, "g1"}, "gone")
    assert Process.alive?(owner)
    assert {:ok, %Result{value: 5}} = NorthTalk.request(g2, "m", "plus", [2, 3])
  end

  test "close_group stops a Group's suspending calls under manual drive" do
    {owner, g1, g2} = suspending_groups(:manual)
    {pid, _, _} = suspend(owner, g1, true)
    ref = Process.monitor(pid)

    assert :ok = NorthTalk.close_group(g1)
    assert_receive {:DOWN, ^ref, :process, ^pid, :killed}
    assert_nothing_left(owner, "g1")
    assert {:error, :unknown_ref} = NorthTalk.answer(owner, {:held, "g1"}, "late")

    pending = NorthTalk.send_request!(g2, "m", "plus", [2, 3])
    NorthTalk.pump!(g2, [])
    assert {:ok, %Result{value: 5}} = NorthTalk.await(pending)
  end

  test "a sibling Group's suspending calls survive another Group's close" do
    {owner, g1, g2} = suspending_groups(:auto)
    _ = suspend(owner, g1, false)
    {pid, pause, hold} = suspend(owner, g2, false)

    assert :ok = NorthTalk.close_group(g1)
    assert Process.alive?(pid)
    assert :ok = NorthTalk.answer(owner, {:held, "g2"}, "kept")
    send(pid, :go)
    assert {:ok, %Result{value: "late"}} = NorthTalk.await(pause)
    assert {:ok, %Result{value: "kept"}} = NorthTalk.await(hold)
    assert :sys.get_state(owner).calls == %{}
  end
end
