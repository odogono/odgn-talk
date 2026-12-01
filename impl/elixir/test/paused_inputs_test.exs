defmodule NorthTalk.PausedInputsTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{Capability, HostError, ObjectKind, TestTransport, TestWire, Verdict}

  @source """
  on go
    ask api to halt
    send done to log
  end go
  """

  @log """
  on note n
  end note
  on done
  end done
  """

  # `halt` runs `fun` inside its callback and sends the test what it got.
  # Its Segment's crossings go to the test as well.
  defp start(fun, opts \\ []) do
    test = self()

    halt = fn [], call ->
      send(test, {:callback, fun.(call)})
      {:ok, nil}
    end

    effect = fn phase, _ ->
      send(test, {:effect, phase})
      :ok
    end

    api =
      Capability.from_functions(
        "api",
        %{"halt" => {[result: "nothing", cost: 1, segment_bound: true], halt}},
        effect: effect
      )

    on_exchange = fn _t, bytes, next ->
      frame = TestWire.decode(bytes)
      {:ok, reply} = next.()
      send(test, {:frame, frame["m"], frame["ref"], frame["features"]})
      {:ok, reply}
    end

    owner =
      start_supervised!(
        {NorthTalk, [transport: TestTransport, drive: :manual, on_exchange: on_exchange, reports_to: test] ++ opts},
        id: make_ref()
      )

    NorthTalk.define_capability!(owner, api)
    grant = NorthTalk.grant!(owner, "api")
    group = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(group, "s", @source, grants: %{"api" => grant})
    NorthTalk.load!(group, "log", @log, [])
    {owner, group}
  end

  defp kinds(reports), do: Enum.map(reports, & &1["kind"])
  defp notes(reports), do: Enum.filter(reports, &(&1["kind"] == "run end" and &1["handler"] == "note"))

  test "requests paused-inputs-v1 in hello and admits a callback's Stop before its result" do
    {_owner, group} =
      start(fn call ->
        {NorthTalk.deliver(call.group, "log", "note", [1]), NorthTalk.stop(call.group, "s")}
      end)

    assert_receive {:frame, "hello", _, features} when is_list(features)
    assert "paused-inputs-v1" in features

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    assert_received {:frame, "deliver", _, _}
    {:ok, pump} = NorthTalk.pump(group)

    # Both were admitted at receipt, inside the Pump's exchange.
    assert_received {:callback, {{:ok, note}, :ok}}
    assert is_binary(note)
    assert_received {:frame, "pump", pump_ref, _}
    assert_received {:frame, "deliver", deliver_ref, _}
    assert_received {:frame, "stop", stop_ref, _}
    assert_received {:frame, "op-result", ^pump_ref, _}
    assert pump_ref < deliver_ref and deliver_ref < stop_ref

    # The Stop landed at the crossing: the Segment rolled back, `send done`
    # never ran, and the delivery waits for the next Pump.
    assert_received {:effect, :begin}
    assert_received {:effect, :rollback}
    refute_received {:effect, :commit}
    assert "stop" in kinds(pump.reports)
    assert notes(pump.reports) == []

    {:ok, next} = NorthTalk.pump(group)
    assert [%{"delivery" => ^note}] = notes(next.reports)
  end

  test "without paused-inputs-v1 a callback's calls are refused, not held" do
    {_owner, group} = start(fn call -> NorthTalk.stop(call.group, "s") end, hide: ["paused-inputs-v1"])

    assert_receive {:frame, "hello", _, nil}
    assert_receive {:frame, "hello", _, features}
    refute "paused-inputs-v1" in features

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    {:ok, pump} = NorthTalk.pump(group)

    assert_received {:callback, {:error, %HostError{code: "reentrant call", detail: detail}}}
    assert detail =~ "paused-inputs-v1"
    refute_received {:frame, "stop", _, _}
    assert_received {:effect, :commit}
    refute "stop" in kinds(pump.reports)
  end

  test "a callback's worker call on its paused Group is refused as reentrant" do
    {owner, group} =
      start(fn call ->
        {NorthTalk.pump(call.group), NorthTalk.new_group(call.owner, "other")}
      end)

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    {:ok, pump} = NorthTalk.pump(group)

    assert_received {:callback,
                     {{:error, %HostError{code: "reentrant call"}}, {:error, %HostError{code: "reentrant call"}}}}

    assert_received {:effect, :commit}
    assert Enum.any?(pump.reports, &(&1["kind"] == "run end" and &1["outcome"] == "completed"))

    # The Session carries on, and the refused Group can be made afterwards.
    assert {:ok, _} = NorthTalk.new_group(owner, "other")
  end

  test "a callback that waits on a Run needing its paused Group times out and the Run still runs" do
    {_owner, group} =
      start(fn call ->
        try do
          NorthTalk.request(call.group, "log", "note", [2], 100)
        catch
          :exit, {:timeout, _} -> :timed_out
        end
      end)

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    {:ok, pump} = NorthTalk.pump(group)

    assert_received {:callback, :timed_out}
    assert_received {:frame, "request", _, _}
    assert_received {:effect, :commit}
    assert notes(pump.reports) == []

    {:ok, next} = NorthTalk.pump(group)
    assert [_] = notes(next.reports)
  end

  test "another process's input for the paused Group is admitted in receipt order; other Groups wait" do
    test = self()

    {owner, group} =
      start(fn _call ->
        send(test, {:paused, self()})

        receive do
          :resume -> :resumed
        end
      end)

    other = NorthTalk.new_group!(owner, "other", [])
    NorthTalk.load!(other, "log", @log, [])

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    pumping = Task.async(fn -> NorthTalk.pump(group) end)
    assert_receive {:paused, callback}

    stopping = Task.async(fn -> NorthTalk.stop(group, "s") end)
    elsewhere = Task.async(fn -> NorthTalk.deliver(other, "log", "note", [3]) end)
    assert :ok = Task.await(stopping)
    refute Task.yield(elsewhere, 50)

    send(callback, :resume)
    assert {:ok, pump} = Task.await(pumping)
    assert {:ok, _} = Task.await(elsewhere)
    assert_received {:effect, :rollback}
    assert "stop" in kinds(pump.reports)
  end

  test "a lifecycle hook's inputs are admitted while its crossing is open" do
    test = self()

    effect = fn
      :begin, effect ->
        send(test, {:hook, NorthTalk.deliver(effect.group, "log", "note", [4])})
        :ok

      phase, _ ->
        send(test, {:effect, phase})
        :ok
    end

    api =
      Capability.from_functions(
        "api",
        %{"halt" => {[result: "nothing", cost: 1, segment_bound: true], fn [], _ -> {:ok, nil} end}},
        effect: effect
      )

    owner = start_supervised!({NorthTalk, transport: TestTransport, drive: :manual})
    NorthTalk.define_capability!(owner, api)
    grant = NorthTalk.grant!(owner, "api")
    group = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(group, "s", @source, grants: %{"api" => grant})
    NorthTalk.load!(group, "log", @log, [])

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    {:ok, _} = NorthTalk.pump(group)
    assert_received {:hook, {:ok, note}}
    assert_received {:effect, :commit}

    {:ok, next} = NorthTalk.pump(group)
    assert Enum.any?(next.reports, &(&1["kind"] == "run end" and &1["delivery"] == note))
  end

  test "admits decide and decide_broadcast inside a callback and from another process while paused" do
    test = self()

    {owner, group} =
      start(fn call ->
        d1 = NorthTalk.decide(call.group, "gate", "allow")
        d2 = NorthTalk.decide_broadcast(call.group, "allow")
        send(test, {:paused, self()})

        receive do
          :resume -> {d1, d2}
        end
      end)

    NorthTalk.load!(group, "gate", "on allow, deciding\n  veto \"nope\"\nend allow\n", [])

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    pumping = Task.async(fn -> NorthTalk.pump(group) end)
    assert_receive {:paused, callback}

    concurrent = Task.async(fn -> NorthTalk.decide(group, "gate", "allow") end)
    assert {:ok, p3} = Task.await(concurrent)

    send(callback, :resume)
    assert {:ok, _pump} = Task.await(pumping)
    assert_received {:callback, {{:ok, p1}, {:ok, p2}}}

    {:ok, _next} = NorthTalk.pump(group)

    for pending <- [p1, p2, p3] do
      assert {:ok, %Verdict{verdict: :vetoed, vetoes: [%{script: "gate", reason: "nope"}]}} =
               NorthTalk.await(pending)
    end

    assert Process.alive?(owner)
  end

  test "admits set_parent, dispose, libraries, object_by_id and defined-Kind object inside a callback" do
    kind = ObjectKind.new("node")
    unknown = ObjectKind.new("unregistered")
    test = self()

    {owner, group} =
      start(fn call ->
        send(test, {:paused, self()})

        result = %{
          libraries: NorthTalk.libraries(call.group),
          found: NorthTalk.object_by_id(call.group, "node", "a"),
          created: NorthTalk.object(call.group, kind, "b", :b),
          unregistered: NorthTalk.object(call.group, unknown, "u", :u),
          set_parent: NorthTalk.set_parent(call.group, %NorthTalk.Object{kind: "node", id: "b", group: "g"}, nil),
          dispose: NorthTalk.dispose(call.group, %NorthTalk.Object{kind: "node", id: "a", group: "g"})
        }

        receive do
          :resume -> result
        end
      end)

    NorthTalk.define_object_kind!(owner, kind)
    a = NorthTalk.object!(group, kind, "a", :a)
    lib = NorthTalk.compile_library!(owner, "util", "1.0.0", "function one\n  return 1\nend one\n", [])
    NorthTalk.add_library!(group, lib)

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    pumping = Task.async(fn -> NorthTalk.pump(group) end)
    assert_receive {:paused, callback}

    # A concurrent caller with an undefined Kind waits until the Pump finishes
    # rather than sending define-object-kind mid-pause.
    deferred_obj = Task.async(fn -> NorthTalk.object(group, unknown, "u2", :u2) end)
    refute Task.yield(deferred_obj, 50)

    send(callback, :resume)
    assert {:ok, _pump} = Task.await(pumping)
    assert {:ok, %NorthTalk.Object{kind: "unregistered", id: "u2"}} = Task.await(deferred_obj)

    assert_received {:callback, result}
    assert {:ok, [%NorthTalk.Library{name: "util"}]} = result.libraries
    assert {:ok, ^a} = result.found
    assert {:ok, %NorthTalk.Object{kind: "node", id: "b"}} = result.created
    assert {:error, %HostError{code: "reentrant call"}} = result.unregistered
    assert :ok = result.set_parent
    assert :ok = result.dispose
  end

  test "a property getter queueing dispose keeps the Object live for the rest of the Pump" do
    owner = start_supervised!({NorthTalk, drive: :manual}, id: make_ref())
    group = NorthTalk.new_group!(owner, "g", [])
    test = self()

    box =
      ObjectKind.new("box",
        props: %{
          "first" => [
            shape: "text",
            get: fn obj ->
              send(test, {:dispose, NorthTalk.dispose(group, obj)})
              {:ok, "one"}
            end
          ],
          "second" => [shape: "text", get: fn _ -> {:ok, "two"} end]
        }
      )

    NorthTalk.define_object_kind!(owner, box)
    obj = NorthTalk.object!(group, box, "b1", %NorthTalk.Object{kind: "box", id: "b1", group: "g"})

    NorthTalk.load!(
      group,
      "s",
      """
      on read_both o
        put the first of o into a
        put the second of o into b
        return a & ":" & b
      end read_both
      """,
      []
    )

    first = NorthTalk.send_request!(group, "s", "read_both", [obj])
    assert {:ok, _} = NorthTalk.pump(group)
    assert_received {:dispose, :ok}
    assert {:ok, %NorthTalk.Result{value: "one:two"}} = NorthTalk.await(first)

    # Disposal drains on the next Pump, so reading the property now fails with object gone.
    after_drain = NorthTalk.send_request!(group, "s", "read_both", [obj])
    assert {:ok, _} = NorthTalk.pump(group)
    assert {:error, %NorthTalk.ScriptError{error: %{"code" => "object gone"}}} = NorthTalk.await(after_drain)
  end

  test "a callback calling a closed sibling Group gets group closed, not reentrant call" do
    test = self()

    {owner, group} =
      start(fn _call ->
        send(test, {:paused, self()})

        receive do
          {:closed, closed} -> {NorthTalk.libraries(closed), NorthTalk.pump(closed)}
        end
      end)

    closed = NorthTalk.new_group!(owner, "closed", [])
    assert :ok = NorthTalk.close_group(closed)

    {:ok, _} = NorthTalk.deliver(group, "s", "go")
    pumping = Task.async(fn -> NorthTalk.pump(group) end)
    assert_receive {:paused, callback}
    send(callback, {:closed, closed})

    assert {:ok, _} = Task.await(pumping)

    assert_received {:callback,
                     {{:error, %HostError{code: "group closed"}}, {:error, %HostError{code: "group closed"}}}}
  end
end
