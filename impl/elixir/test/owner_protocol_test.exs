defmodule NorthTalk.OwnerProtocolTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{Binary, HostError, ScriptError, TestTransport, TestWire}

  @source "on go\n  ask api to ping\nend go\n"

  defp setup_group(scenario, opts \\ []) do
    observer = self()
    opts = if scenario == :malformed_need, do: Keyword.put(opts, :binary_callbacks, true), else: opts

    on_exchange = fn _t, bytes, next ->
      frame = TestWire.decode(bytes)
      send(observer, {:frame, frame["m"], frame["ref"]})

      case {scenario, frame["m"]} do
        {:trap, "pump"} ->
          {:error, :injected_trap}

        {:refuse_need, "op-result"} ->
          {:refused, :injected_refusal}

        _ ->
          {:ok, bytes} = next.()
          binary? = Binary.binary?(bytes)
          reply = TestWire.decode(bytes)

          reply =
            if scenario == :bad_ref and frame["m"] == "pump",
              do: put_in(reply["ref"], -1),
              else: reply

          reply =
            if scenario == :invalid_drain and reply["ok"]["reports"] do
              drain = %{"kind" => "broadcast drained", "broadcast" => "b1", "recipients" => ["d2", "d2"]}
              update_in(reply["ok"]["reports"], &(&1 ++ [drain]))
            else
              reply
            end

          send(observer, {:reply, frame["m"], if(reply["need"], do: :need, else: :final)})
          bytes = if(binary?, do: Binary.encode(reply), else: Jason.encode!(reply))

          bytes =
            if scenario == :malformed_need and binary? and reply["need"],
              do: binary_part(bytes, 0, byte_size(bytes) - 1),
              else: bytes

          {:ok, bytes}
      end
    end

    {:ok, owner} =
      NorthTalk.start_link(
        [
          transport: TestTransport,
          on_start: &send(observer, {:backend, &1.pid}),
          on_exchange: on_exchange
        ] ++ opts
      )

    ping = fn [], _ -> :not_a_result end

    :ok =
      NorthTalk.define_capability!(owner, NorthTalk.Capability.from_functions("api", %{"ping" => {[cost: 1], ping}}))

    grant = NorthTalk.grant!(owner, "api")
    group = NorthTalk.new_group!(owner, "g", [])
    NorthTalk.load!(group, "s", @source, grants: %{"api" => grant})
    {owner, group}
  end

  test "a probe cannot substitute for the drain acknowledgement" do
    Process.flag(:trap_exit, true)

    on_exchange = fn _t, bytes, next ->
      frame = TestWire.decode(bytes)
      {:ok, reply} = next.()

      if frame["m"] == "hello" and "broadcast-drained-v1" in (frame["features"] || []) do
        reply = update_in(TestWire.decode(reply), ["ok", "features"], &(&1 -- ["broadcast-drained-v1"]))
        {:ok, Jason.encode!(reply)}
      else
        {:ok, reply}
      end
    end

    assert {:error, %HostError{code: "incompatible core", detail: "missing feature broadcast-drained-v1"}} =
             NorthTalk.start_link(transport: TestTransport, on_exchange: on_exchange)
  end

  test "a malformed Restore batch loses the instance before forwarding any Report" do
    Process.flag(:trap_exit, true)

    on_exchange = fn _t, bytes, next ->
      {:ok, reply} = next.()

      if TestWire.decode(bytes)["m"] == "restore" do
        drain = %{"kind" => "broadcast drained", "broadcast" => "b1", "recipients" => ["d1"]}
        corrupt = put_in(Jason.decode!(reply), ["ok", "reports"], [drain, drain])
        {:ok, Jason.encode!(corrupt)}
      else
        {:ok, reply}
      end
    end

    {:ok, owner} = NorthTalk.start_link(transport: TestTransport, on_exchange: on_exchange, reports_to: self())
    save = NorthTalk.save!(NorthTalk.new_group!(owner, "source", []))
    catch_exit(NorthTalk.restore(owner, "copy", save))
    assert_receive {:EXIT, ^owner, {:shutdown, {:instance_lost, :invalid_broadcast_drain_id}}}
    refute_received {:north_talk, _, _}
  end

  test "a Pump forwards each complete drain in order" do
    owner = start_supervised!({NorthTalk, drive: :manual, reports_to: self()})
    group = NorthTalk.new_group!(owner, "g", [])
    for name <- ["z", "a"], do: NorthTalk.load!(group, name, "on ping\n return 1\nend ping", [])
    assert {:ok, first} = NorthTalk.broadcast(group, "ping")
    assert {:ok, empty} = NorthTalk.broadcast(group, "absent")
    assert %{reports: [a, b | _]} = NorthTalk.pump!(group, [])
    assert a == %{"kind" => "broadcast drained", "broadcast" => first, "recipients" => ["d1", "d2"]}
    assert b == %{"kind" => "broadcast drained", "broadcast" => empty, "recipients" => []}
    assert_receive {:north_talk, ^group, ^a}
    assert_receive {:north_talk, ^group, ^b}
    refute_receive {:north_talk, ^group, %{"kind" => "broadcast drained"}}
  end

  test "an interim Operation need is answered under its Pump ref before the next exchange" do
    {_owner, group} = setup_group(:needs)
    assert {:error, %ScriptError{error: %{"code" => "host error"}}} = NorthTalk.request(group, "s", "go")
    assert_receive {:frame, "pump", ref}
    assert_receive {:reply, "pump", :need}
    assert_receive {:frame, "op-result", ^ref}
    assert_receive {:reply, "op-result", :final}
  end

  for {scenario, reason} <- [
        trap: :injected_trap,
        invalid_drain: :invalid_broadcast_drain_id,
        bad_ref: :invalid_reply,
        malformed_need: :invalid_reply,
        refuse_need: :interim_answer_refused
      ] do
    test "#{scenario} loses the instance and fails the waiting request" do
      Process.flag(:trap_exit, true)
      {owner, group} = setup_group(unquote(scenario))
      assert_receive {:backend, backend}
      assert {:error, %HostError{code: "instance lost"}} = NorthTalk.request(group, "s", "go")
      assert_receive {:EXIT, ^owner, {:shutdown, {:instance_lost, reason}}}
      assert reason == unquote(reason) or elem(reason, 0) == unquote(reason)
      ref = Process.monitor(backend)
      assert_receive {:DOWN, ^ref, :process, ^backend, _}
    end
  end

  test "killing the owner closes its backend" do
    {owner, _group} = setup_group(:needs)
    assert_receive {:backend, backend}
    ref = Process.monitor(backend)
    Process.unlink(owner)
    Process.exit(owner, :kill)
    assert_receive {:DOWN, ^ref, :process, ^backend, _}
  end
end
